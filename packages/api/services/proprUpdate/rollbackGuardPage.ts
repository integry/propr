/**
 * The standalone rollback page the rollback guard answers a top-level page
 * load with while the instance cannot be reached (#4118, F4): a reload of a
 * dashboard tab during an update whose new version never comes up would
 * otherwise be replayed to the dead instance and hang, and the dashboard,
 * which holds the rollback key, could never load again.
 *
 * Inline HTML and script only (no asset could be loaded). The script reads the
 * key the dashboard kept in this tab's session storage (`propr.flyUpdate.wait`,
 * see propr-ui/src/pages/SettingsPage/flyUpdateWait.ts), polls the guard for
 * the update and the rollback, and offers [Roll back now] and, while an
 * automatic rollback counts down, [Keep waiting]. A tab without the key is
 * pointed at the CLI, which needs nothing from the instance.
 */

export interface RollbackGuardPageConfig {
  app: string;
  /** The instance's Machine (the one being updated). */
  machineId: string;
  fromVersion: string | null;
  toVersion: string | null;
  /** The guard's own Machine (FLY_MACHINE_ID in the guard), when known. */
  guardMachineId?: string | null;
}

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

export function renderRollbackGuardPage(config: RollbackGuardPageConfig): string {
  const from = config.fromVersion ?? 'the previous version';
  const to = config.toVersion ?? 'the new version';
  const cli = `propr deploy fly --update --rollback --app ${config.app}`;
  // In a script element: `<` escaped so no value can close it.
  const data = JSON.stringify({
    app: config.app, instanceMachineId: config.machineId, guardMachineId: config.guardMachineId ?? null, from, to, cli,
  }).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ProPR update: ${escapeHtml(to)} is not answering</title>
<style>
body{margin:0;font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;background:#f8fafc;color:#0f172a}
main{max-width:36rem;margin:10vh auto;padding:1.5rem;background:#fff;border:1px solid #e2e8f0;border-radius:.5rem}
h1{font-size:1.15rem;margin:0 0 .5rem}
p{margin:.5rem 0}
.warn{background:#fffbeb;border:1px solid #fde68a;padding:.75rem;border-radius:.375rem}
.error{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;padding:.75rem;border-radius:.375rem}
.ok{color:#047857}
button{font:inherit;padding:.4rem .8rem;border-radius:.25rem;border:1px solid #cbd5e1;background:#fff;cursor:pointer;margin-right:.5rem}
button.primary{background:#2563eb;border-color:#2563eb;color:#fff}
button:disabled{opacity:.5;cursor:not-allowed}
code{background:#f1f5f9;padding:.1rem .3rem;border-radius:.25rem;word-break:break-all}
small{color:#475569}
</style>
</head>
<body>
<main>
<h1>Updating ProPR to ${escapeHtml(to)}</h1>
<p id="state" role="status">The instance is not answering. Checking the update…</p>
<div id="countdown" class="warn" hidden role="alert"></div>
<p id="actions" hidden>
<button id="rollback" class="primary" type="button">Roll back now</button>
<button id="keep" type="button" hidden>Keep waiting</button>
</p>
<p id="error" class="error" hidden role="alert"></p>
<p><small>From a terminal, this always works: <code>${escapeHtml(cli)}</code></small></p>
</main>
<script>
(function () {
  var page = ${data};
  var guard = null;
  try {
    var wait = JSON.parse(window.sessionStorage.getItem('propr.flyUpdate.wait') || 'null');
    guard = wait && wait.recovery && wait.recovery.guard && typeof wait.recovery.guard.key === 'string' ? wait.recovery.guard : null;
  } catch (e) { guard = null; }
  var $ = function (id) { return document.getElementById(id); };
  var show = function (id, text) { var el = $(id); if (text !== undefined) el.textContent = text; el.hidden = false; };
  var hide = function (id) { $(id).hidden = true; };
  if (!guard) {
    show('state', 'This tab does not hold the key of the update, so it cannot roll it back. The tab that started the update can (reload it), or roll back from a terminal with the command below.');
    return;
  }
  var due = null;
  var dueReceivedAt = 0;
  var busy = false;
  var finished = false;
  function call(path) {
    return fetch(path, {
      method: 'POST', cache: 'no-store', credentials: 'omit',
      headers: { 'Content-Type': 'application/json', 'fly-force-instance-id': guard.machineId },
      body: JSON.stringify({ key: guard.key })
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        if (!response.ok) {
          var error = new Error(body && body.error ? body.error : 'The rollback guard answered HTTP ' + response.status);
          error.answered = true;
          throw error;
        }
        return body;
      });
    });
  }
  function mmss(ms) {
    var s = Math.max(0, Math.ceil(ms / 1000));
    var m = Math.floor(s / 60);
    s = s % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }
  function tick() {
    if (!due || finished) return;
    var left = due.dueInMs - (Date.now() - dueReceivedAt);
    show('countdown', 'The new version isn\\u2019t starting. Rolling back automatically in ' + mmss(left) + ' (' + due.reason + ').');
  }
  function reloadSoon() {
    if (finished) return;
    finished = true;
    setTimeout(function () { window.location.reload(); }, 4000);
  }
  function render(body) {
    var rollback = body.rollback;
    var update = body.update || {};
    hide('error');
    if (rollback) {
      due = null;
      hide('countdown');
      hide('actions');
      var because = rollback.automatic ? ' automatically, because ' + rollback.automatic : '';
      if (rollback.phase === 'rolled_back') {
        show('state', 'Rolled back to ' + page.from + because + '. Reloading the dashboard\\u2026');
        $('state').className = 'ok';
        try { window.sessionStorage.removeItem('propr.flyUpdate.wait'); } catch (e) {}
        reloadSoon();
      } else if (rollback.phase === 'failed') {
        show('state', 'The rollback did not finish.');
        show('error', rollback.message);
      } else {
        show('state', 'Rolling back to ' + page.from + because + ': the Machine restores the database if the new version migrated it, then switches back. This takes a minute or two.');
      }
      return;
    }
    if (update.instanceUp) {
      show('state', 'The instance reports ' + page.to + '. Reloading the dashboard\\u2026');
      reloadSoon();
      return;
    }
    show('state', update.switched
      ? page.to + ' has not reported healthy yet' + (update.exits ? ' (it exited ' + update.exits + ' time' + (update.exits === 1 ? '' : 's') + ')' : '') + '. You can roll back to ' + page.from + ' now.'
      : 'Fly is switching the Machine to ' + page.to + '. You can roll back to ' + page.from + ' at any time.');
    show('actions');
    var auto = update.autoRollback;
    if (auto && auto.close) {
      due = auto;
      dueReceivedAt = Date.now();
      tick();
      $('keep').hidden = !update.canKeepWaiting;
    } else {
      due = null;
      hide('countdown');
      $('keep').hidden = true;
    }
  }
  function poll() {
    if (finished) return;
    call('/api/updates/fly/guard/rollback/status').then(render, function (error) {
      if (error && error.answered) { show('error', error.message); return; }
      // The guard left: the update came up, or the rollback ended. A reload loads whatever answers now.
      show('state', 'The rollback guard no longer answers: the instance is probably up again. Reloading\\u2026');
      reloadSoon();
    });
  }
  function act(path, button) {
    if (busy) return;
    busy = true;
    $(button).disabled = true;
    call(path).then(function () { poll(); }, function (error) { show('error', error.message + ' Or roll back from a terminal: ' + page.cli); })
      .then(function () { busy = false; $(button).disabled = false; });
  }
  $('rollback').onclick = function () { act('/api/updates/fly/guard/rollback', 'rollback'); };
  $('keep').onclick = function () { act('/api/updates/fly/guard/keep-waiting', 'keep'); };
  poll();
  setInterval(poll, 3000);
  setInterval(tick, 1000);
})();
</script>
</body>
</html>
`;
}
