const UpgradePageStrings = {
  upgrading: () => 'Upgrading database...',
  stopped: () => "We couldn't upgrade the database",
  logged: (file: string) => `The log is in ${file}`,
  windowControls: () => 'Window controls',
  minimise: () => 'Minimise',
  maximise: () => 'Maximise',
  close: () => 'Close',
};

/**
 * The page shown while the catalogue is upgraded, which opens the app once the server answers.
 * Whole in itself, with the values of `tokens.stylex.ts` and the layout of `precompile_page.tsx`.
 */
export const upgradePage = (logFile: string): string => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Bowerbird</title>
    <style>
      :root { color-scheme: dark; }
      html, body { height: 100%; margin: 0; }
      body {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 12px;
        background: #14161a;
        color: #e8e4da;
        font-family: 'Space Grotesk', 'Trebuchet MS', sans-serif;
        -webkit-font-smoothing: antialiased;
      }
      h2 { margin: 0 0 8px; font-size: 18.7px; font-weight: 600; letter-spacing: -0.01em; }
      [role='status'] { text-align: center; }
      p { margin: 0 16px; font-size: 13px; overflow-wrap: anywhere; user-select: text; }
      #bar { width: 280px; height: 3px; border-radius: 2px; background: #232833; overflow: hidden; }
      #bar::before {
        content: '';
        display: block;
        width: 40%;
        height: 100%;
        border-radius: 2px;
        background: #4c7df0;
        animation: slide 1.4s ease-in-out infinite;
      }
      @keyframes slide {
        from { transform: translateX(-100%); }
        to { transform: translateX(250%); }
      }
      @media (prefers-reduced-motion: reduce) {
        #bar::before { animation: none; }
      }
      #bar[hidden] { display: block; visibility: hidden; }
      #controls { position: fixed; top: 0; right: 0; display: flex; }
      #controls[hidden] { display: none; }
      #controls button {
        width: 46px;
        height: 40px;
        border: 0;
        padding: 0;
        background: transparent;
        color: #ffffff;
        font: 10px/1 'Segoe Fluent Icons', 'Segoe MDL2 Assets';
      }
      #controls button:hover { background: #ffffff0f; }
      #controls button:last-child:hover { background: #c42b1c; }
    </style>
  </head>
  <body data-tauri-drag-region="deep">
    <div role="status">
      <h2 id="heading">${UpgradePageStrings.upgrading()}</h2>
      <p id="logged" hidden>${Bun.escapeHTML(UpgradePageStrings.logged(logFile))}</p>
    </div>
    <div id="bar" role="progressbar" aria-labelledby="heading"></div>
    <div id="controls" role="group" aria-label="${UpgradePageStrings.windowControls()}" hidden>
      <button data-command="minimize" aria-label="${UpgradePageStrings.minimise()}">&#xe921;</button>
      <button data-command="toggle_maximize" aria-label="${UpgradePageStrings.maximise()}">&#xe922;</button>
      <button data-command="close" aria-label="${UpgradePageStrings.close()}">&#xe8bb;</button>
    </div>
    <script>
      // The Windows app's window has no title bar (\`caption_buttons.tsx\`).
      const invoke = window.__TAURI__?.core?.invoke;
      const controls = document.getElementById('controls');
      controls.hidden = invoke == null || !navigator.userAgent.includes('Windows');
      for (const button of controls.children)
        button.onclick = () => invoke('plugin:window|' + button.dataset.command);
      const POLL_MS = 500;
      const UNANSWERED_UNTIL_STOPPED = 20;
      let unanswered = 0;
      function show(stopped) {
        document.getElementById('heading').textContent = stopped
          ? ${JSON.stringify(UpgradePageStrings.stopped())}
          : ${JSON.stringify(UpgradePageStrings.upgrading())};
        document.getElementById('logged').hidden = !stopped;
        document.getElementById('bar').hidden = stopped;
      }
      async function check() {
        try {
          const response = await fetch('/', { cache: 'no-store' });
          if (response.status < 500) return location.reload();
          // A proxy answers 502 or 504 for a server that has gone.
          unanswered = response.status === 503 ? 0 : unanswered + 1;
        } catch {
          unanswered += 1;
        }
        show(unanswered >= UNANSWERED_UNTIL_STOPPED);
        setTimeout(check, POLL_MS);
      }
      setTimeout(check, POLL_MS);
    </script>
  </body>
</html>
`;
