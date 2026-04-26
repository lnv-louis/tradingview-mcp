/**
 * Core alert logic.
 */
import { evaluate, evaluateAsync, safeBacktickBody } from '../connection.js';

/**
 * Default alert expiration window. Matches TradingView's UI default. Callers
 * can override via the `expiration_days` argument on `create()` — useful for
 * weekly/monthly setups where 30 days isn't enough.
 *
 * Source of truth — referenced by both the schema description in
 * src/tools/alerts.js and the `create()` function below.
 */
export const DEFAULT_EXPIRATION_DAYS = 30;
export const MAX_EXPIRATION_DAYS = 60;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Map user-friendly condition names to TV's internal condition types.
 * TV uses these under the hood:
 *   cross       — triggers on any cross (up OR down)
 *   cross_up    — triggers only when price crosses upward through the level
 *   cross_down  — triggers only when price crosses downward through the level
 */
function normalizeCondition(condition) {
  if (!condition) return 'cross';
  const c = String(condition).toLowerCase().trim();
  if (c === 'cross' || c === 'crossing') return 'cross';
  if (c === 'greater_than' || c === 'above' || c === 'cross_above' || c === 'cross_up') return 'cross_up';
  if (c === 'less_than' || c === 'below' || c === 'cross_below' || c === 'cross_down') return 'cross_down';
  return 'cross'; // permissive fallback
}

/**
 * T31 — Alert message / condition price-parity validator.
 *
 * If an alert `message` cites one or more prices (as $-prefixed tokens), at
 * least one must match the alert's `condition.value` within 0.5% — otherwise
 * the alert is a schema-drift bug: the user reads the message on their phone
 * assuming one level, but the actual trigger is something else. Two such
 * drifts were observed on 2026-04-22 / 23 (TSCO alert 4532985422 msg "$43.20"
 * / cross_up 54.80; RKLB 4535762585 msg "$78.60" / cross_down 84.61).
 *
 * Rules:
 *   - Message with no $-prefixed numeric tokens → pass (not every alert cites
 *     a price, e.g., "AMZN bull setup firing").
 *   - Any cited price within 0.5% of numericPrice → pass. Other numbers
 *     (SL / T1 / T2 context) may differ from condition.value without failing.
 *   - Otherwise → refuse with cited-prices list + actual condition value.
 *
 * Tolerance 0.5% allows cosmetic rounding ($390 vs $390.01) without masking
 * real drift ($43.20 vs 54.80 = 27% gap, far beyond tolerance).
 */
function validateMessageConditionParity(message, numericPrice) {
  if (!message || typeof message !== 'string') return { ok: true };
  if (!isFinite(numericPrice) || numericPrice <= 0) return { ok: true };
  const matches = [...message.matchAll(/\$(\d+(?:\.\d+)?)/g)];
  if (matches.length === 0) return { ok: true };
  const tolerance = 0.005;
  const cited = matches.map(m => Number(m[1])).filter(n => isFinite(n) && n > 0);
  if (cited.length === 0) return { ok: true };
  const match = cited.find(p => Math.abs(p - numericPrice) / numericPrice <= tolerance);
  if (match !== undefined) return { ok: true };
  return {
    ok: false,
    reason: `message cites [${cited.map(p => '$' + p).join(', ')}], none within 0.5% of condition.value $${numericPrice}`,
    cited,
    condition_value: numericPrice,
  };
}

export async function create({ condition, price, message, expiration_days }) {
  if (price == null || isNaN(Number(price))) {
    return { success: false, error: 'price is required and must be a number', source: 'rest_api' };
  }
  const numericPrice = Number(price);

  // Read the active chart's symbol directly from TV's internal API.
  // Falls back to whatever `chart_get_state` would return.
  const symbolInfo = await evaluate(`
    (function() {
      try {
        var chart = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget;
        var model = chart.model();
        var sym = model.mainSeries().symbol();
        var info = model.mainSeries().symbolInfo ? model.mainSeries().symbolInfo() : null;
        return {
          symbol: sym,
          currency: (info && info.currency_code) || 'USD',
          resolution: model.mainSeries().properties().interval.value() || '1'
        };
      } catch(e) { return { error: e.message }; }
    })()
  `);

  if (!symbolInfo || symbolInfo.error || !symbolInfo.symbol) {
    return { success: false, error: 'Could not read active chart symbol: ' + (symbolInfo?.error || 'unknown'), source: 'rest_api' };
  }

  // TV's create_alert endpoint wants `symbol` as a custom marker string:
  //   "=" + JSON.stringify({ symbol, adjustment, currency-id })
  const symbolMarker = '=' + JSON.stringify({
    symbol: symbolInfo.symbol,
    adjustment: 'dividends',
    'currency-id': symbolInfo.currency
  });

  const defaultMessage = message || `${symbolInfo.symbol.split(':').pop()} ${condition ? String(condition).toLowerCase() : 'crossing'} ${numericPrice}`;
  const condType = normalizeCondition(condition);

  // T31 — refuse the create if the message cites a price that disagrees with the condition value.
  // Prevents the "phone alert says $X, actual trigger is $Y" drift (observed twice in Session 18).
  const parity = validateMessageConditionParity(defaultMessage, numericPrice);
  if (!parity.ok) {
    return {
      success: false,
      error: 'message-condition price mismatch — ' + parity.reason,
      cited_prices: parity.cited,
      condition_value: parity.condition_value,
      hint: 'Align the price in the `message` field to match the `price` arg, or remove price tokens from the message.',
      source: 'rest_api_prechecked',
    };
  }

  const days = Number.isFinite(Number(expiration_days)) && Number(expiration_days) > 0
    ? Math.min(Math.floor(Number(expiration_days)), MAX_EXPIRATION_DAYS)
    : DEFAULT_EXPIRATION_DAYS;
  const expiration = new Date(Date.now() + days * MS_PER_DAY).toISOString();

  const payload = {
    symbol: symbolMarker,
    resolution: String(symbolInfo.resolution || '1'),
    message: defaultMessage,
    sound_file: null,
    sound_duration: 0,
    popup: true,
    expiration,
    auto_deactivate: true,
    email: false,
    sms_over_email: false,
    mobile_push: true,
    web_hook: null,
    name: null,
    conditions: [{
      type: condType,
      frequency: 'on_first_fire',
      series: [{ type: 'barset' }, { type: 'value', value: numericPrice }],
      resolution: String(symbolInfo.resolution || '1')
    }],
    active: true,
    ignore_warnings: true
  };

  // Use evaluateAsync (awaits the fetch promise). NOTE: do NOT set Content-Type.
  // TV's own create_alert request has no Content-Type header, relying on the browser's
  // default for string bodies — a custom Content-Type triggers a CORS preflight that the
  // server rejects, which was the root cause of the DOM-fallback era failures.
  const body = JSON.stringify({ payload });
  const escapedBody = safeBacktickBody(body);
  const response = await evaluateAsync(`
    fetch('https://pricealerts.tradingview.com/create_alert', {
      method: 'POST',
      credentials: 'include',
      body: \`${escapedBody}\`
    }).then(function(r) { return r.text().then(function(t) { return { status: r.status, body: t }; }); })
      .catch(function(e) { return { error: e.message }; })
  `);

  if (!response || response.error) {
    return { success: false, error: response?.error || 'no response', source: 'rest_api' };
  }

  let parsed = null;
  try { parsed = JSON.parse(response.body); } catch (e) { /* not JSON */ }

  if (parsed?.s === 'ok' && parsed?.r) {
    const created = parsed.r;
    return {
      success: true,
      alert_id: created.alert_id || null,
      symbol: symbolInfo.symbol,
      price: numericPrice,
      condition: condType,
      message: defaultMessage,
      expiration: created.expiration || expiration,
      source: 'rest_api'
    };
  }

  return {
    success: false,
    error: parsed?.errmsg || parsed?.err?.code || response.body?.substring(0, 200) || 'unknown',
    http_status: response.status,
    source: 'rest_api'
  };
}

export async function list() {
  // Use pricealerts REST API — returns structured data with alert_id, symbol, price, conditions
  const result = await evaluateAsync(`
    fetch('https://pricealerts.tradingview.com/list_alerts', { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.s !== 'ok' || !Array.isArray(data.r)) return { alerts: [], error: data.errmsg || 'Unexpected response' };
        return {
          alerts: data.r.map(function(a) {
            var sym = '';
            try { sym = JSON.parse(a.symbol.replace(/^=/, '')).symbol || a.symbol; } catch(e) { sym = a.symbol; }
            return {
              alert_id: a.alert_id,
              symbol: sym,
              type: a.type,
              message: a.message,
              active: a.active,
              condition: a.condition,
              resolution: a.resolution,
              created: a.create_time,
              last_fired: a.last_fire_time,
              expiration: a.expiration,
            };
          })
        };
      })
      .catch(function(e) { return { alerts: [], error: e.message }; })
  `);
  return { success: true, alert_count: result?.alerts?.length || 0, source: 'internal_api', alerts: result?.alerts || [], error: result?.error };
}

/**
 * Delete one or more alerts via TV's internal REST API
 *   POST https://pricealerts.tradingview.com/delete_alerts
 *   Body: {"payload":{"alert_ids":[id1, id2, ...]}}
 *   Headers: none (custom Content-Type triggers CORS preflight; send as plain string body)
 *
 * Accepts:
 *   - { alert_id: 12345 }       — delete a single alert
 *   - { alert_ids: [1, 2, 3] }  — delete multiple in one call (TV supports bulk natively)
 *   - { delete_all: true }      — list() first, then delete every id
 */
export async function deleteAlerts({ alert_id, alert_ids, delete_all } = {}) {
  let ids = [];

  if (delete_all) {
    const listed = await list();
    ids = (listed?.alerts || []).map(a => a.alert_id).filter(x => x != null);
    if (ids.length === 0) {
      return { success: true, deleted_count: 0, note: 'No alerts to delete', source: 'rest_api' };
    }
  } else if (Array.isArray(alert_ids) && alert_ids.length > 0) {
    ids = alert_ids.map(Number).filter(x => !isNaN(x));
  } else if (alert_id != null) {
    const n = Number(alert_id);
    if (isNaN(n)) throw new Error('alert_id must be a number');
    ids = [n];
  } else {
    throw new Error('Pass one of: alert_id (number), alert_ids (array), or delete_all: true');
  }

  const body = JSON.stringify({ payload: { alert_ids: ids } });
  const escapedBody = safeBacktickBody(body);
  const response = await evaluateAsync(`
    fetch('https://pricealerts.tradingview.com/delete_alerts', {
      method: 'POST',
      credentials: 'include',
      body: \`${escapedBody}\`
    }).then(function(r) { return r.text().then(function(t) { return { status: r.status, body: t }; }); })
      .catch(function(e) { return { error: e.message }; })
  `);

  if (!response || response.error) {
    return { success: false, error: response?.error || 'no response', attempted_ids: ids, source: 'rest_api' };
  }

  let parsed = null;
  try { parsed = JSON.parse(response.body); } catch(e) { /* not JSON */ }

  if (parsed?.s === 'ok') {
    return {
      success: true,
      deleted_count: ids.length,
      deleted_ids: ids,
      source: 'rest_api'
    };
  }

  return {
    success: false,
    error: parsed?.errmsg || parsed?.err?.code || (response.body ? String(response.body).substring(0, 200) : 'unknown'),
    http_status: response.status,
    attempted_ids: ids,
    source: 'rest_api'
  };
}

const INDICATOR_DEFAULT_EXPIRATION_DAYS = 30;
const INDICATOR_MAX_EXPIRATION_DAYS = 60;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Create an *indicator* alert that fires on a Pine `alertcondition()` signal.
 *
 * Companion to `create()` — where `create()` produces a price-level alert via
 * the TV alert dialog, this posts directly to TV's REST endpoint with an
 * `alert_cond` condition referencing a saved Pine script's plot index. The
 * intended use is automating strategy-style Pine alerts (BUY/SELL signals
 * piped to a webhook URL) without clicking through the UI for each one.
 *
 * Required arguments (caller must look these up from a saved Pine script):
 *   - pine_id        — e.g. "USER;abc123..." (from `pine_list_scripts`)
 *   - alert_cond_id  — e.g. "plot_12" (Pine plot index of the alertcondition)
 *   - inputs         — input map matching the script's `input.X(...)` order:
 *                      { in_0: ..., in_1: ..., __profile: false, pineFeatures: '...' }
 *   - offsets_by_plot — { plot_0: 0, ..., plot_N-1: 0 } where N = the
 *                       alert_cond_id index
 *
 * Optional:
 *   - pine_version    — saved script version (default "1.0")
 *   - symbol          — TV symbol like "OANDA:USDJPY". Defaults to active chart.
 *   - currency        — currency-id for the symbol marker. Defaults to active chart.
 *   - resolution      — TF like "60", "240", "D". Defaults to active chart.
 *   - message         — alert payload. Supports {{ticker}}, {{close}} placeholders.
 *   - web_hook        — webhook URL TV will POST the message to on fire.
 *   - frequency       — "on_bar_close" (default), "once_per_bar", or "all".
 *   - expiration_days — defaults to 30, capped at 60.
 *   - active          — defaults to true.
 *
 * Determining `alert_cond_id` (gotcha): TV counts Pine plot-emitting calls in
 * source order — `plot()`, `plotshape()`, `bgcolor()`, AND `alertcondition()`.
 * `hline()` is NOT counted. So a script with 10 `plot()` + 2 `plotshape()` +
 * 2 `alertcondition()` (BUY then SELL) yields BUY = `plot_12`, SELL = `plot_13`.
 * Easiest discovery: create one alert manually in the TV UI, then call
 * `alert_list` and read the resulting `alert_cond_id` plus the `inputs` /
 * `offsets_by_plot` shape from the response.
 *
 * CORS note: do NOT add a Content-Type header on the fetch — a custom
 * Content-Type triggers a preflight OPTIONS that pricealerts.tradingview.com
 * rejects. The server happily parses the body without an explicit Content-Type.
 */
export async function createIndicator({
  pine_id,
  pine_version,
  alert_cond_id,
  inputs,
  offsets_by_plot,
  symbol,
  currency,
  resolution,
  message,
  web_hook,
  frequency,
  expiration_days,
  active,
} = {}) {
  if (!pine_id || typeof pine_id !== 'string') {
    return { success: false, error: 'pine_id is required (e.g. "USER;abc123..." from pine_list_scripts)', source: 'rest_api' };
  }
  if (!alert_cond_id || typeof alert_cond_id !== 'string') {
    return { success: false, error: 'alert_cond_id is required (e.g. "plot_12")', source: 'rest_api' };
  }
  if (!inputs || typeof inputs !== 'object') {
    return { success: false, error: 'inputs is required (object matching the script\'s input.X order)', source: 'rest_api' };
  }
  if (!offsets_by_plot || typeof offsets_by_plot !== 'object') {
    return { success: false, error: 'offsets_by_plot is required (e.g. { plot_0: 0, plot_1: 0, ... })', source: 'rest_api' };
  }

  // Resolve symbol / currency / resolution from active chart if not provided.
  let resolvedSymbol = symbol;
  let resolvedCurrency = currency;
  let resolvedResolution = resolution;

  if (!resolvedSymbol || !resolvedCurrency || !resolvedResolution) {
    const symbolInfo = await evaluate(`
      (function() {
        try {
          var chart = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget;
          var model = chart.model();
          var sym = model.mainSeries().symbol();
          var info = model.mainSeries().symbolInfo ? model.mainSeries().symbolInfo() : null;
          return {
            symbol: sym,
            currency: (info && info.currency_code) || 'USD',
            resolution: model.mainSeries().properties().interval.value() || '1'
          };
        } catch(e) { return { error: e.message }; }
      })()
    `);
    if (!symbolInfo || symbolInfo.error || !symbolInfo.symbol) {
      return { success: false, error: 'Could not read active chart symbol: ' + (symbolInfo?.error || 'unknown') + ' — pass symbol/currency/resolution explicitly', source: 'rest_api' };
    }
    resolvedSymbol = resolvedSymbol || symbolInfo.symbol;
    resolvedCurrency = resolvedCurrency || symbolInfo.currency;
    resolvedResolution = resolvedResolution || String(symbolInfo.resolution || '1');
  }

  const symbolMarker = '=' + JSON.stringify({
    symbol: resolvedSymbol,
    adjustment: 'dividends',
    'currency-id': resolvedCurrency,
  });

  const days = Number.isFinite(Number(expiration_days)) && Number(expiration_days) > 0
    ? Math.min(Math.floor(Number(expiration_days)), INDICATOR_MAX_EXPIRATION_DAYS)
    : INDICATOR_DEFAULT_EXPIRATION_DAYS;
  const expiration = new Date(Date.now() + days * MS_PER_DAY).toISOString();

  const payload = {
    symbol: symbolMarker,
    resolution: String(resolvedResolution),
    message: message || '',
    sound_file: null,
    sound_duration: 0,
    popup: false,
    expiration,
    auto_deactivate: false,
    email: false,
    sms_over_email: false,
    mobile_push: false,
    web_hook: web_hook || null,
    name: null,
    conditions: [{
      type: 'alert_cond',
      frequency: frequency || 'on_bar_close',
      alert_cond_id,
      series: [{
        type: 'study',
        study: 'Script@tv-scripting-101',
        offsets_by_plot,
        inputs,
        pine_id,
        pine_version: pine_version || '1.0',
      }],
      resolution: String(resolvedResolution),
    }],
    active: active !== false,
    ignore_warnings: true,
  };

  // CORS-critical: do NOT set a Content-Type header. A custom Content-Type
  // triggers a preflight OPTIONS that pricealerts.tradingview.com rejects.
  // The server happily parses the body without an explicit Content-Type.
  // Embedding the body as a JSON string literal (via JSON.stringify) is the
  // simplest safe way to inject it into the evaluateAsync template.
  const body = JSON.stringify({ payload });
  const response = await evaluateAsync(`
    fetch('https://pricealerts.tradingview.com/create_alert', {
      method: 'POST',
      credentials: 'include',
      body: ${JSON.stringify(body)}
    }).then(function(r) { return r.text().then(function(t) { return { status: r.status, body: t }; }); })
      .catch(function(e) { return { error: e.message }; })
  `);

  if (!response || response.error) {
    return { success: false, error: response?.error || 'no response', source: 'rest_api' };
  }

  let parsed = null;
  try { parsed = JSON.parse(response.body); } catch (e) { /* not JSON */ }

  if (parsed?.s === 'ok' && parsed?.r) {
    const created = parsed.r;
    return {
      success: true,
      alert_id: created.alert_id || null,
      symbol: resolvedSymbol,
      pine_id,
      alert_cond_id,
      resolution: String(resolvedResolution),
      message: payload.message,
      web_hook: payload.web_hook,
      expiration: created.expiration || expiration,
      source: 'rest_api',
    };
  }

  return {
    success: false,
    error: parsed?.errmsg || parsed?.err?.code || (response.body ? String(response.body).substring(0, 200) : 'unknown'),
    http_status: response.status,
    hint: 'Common cause: alert_cond_id off-by-one (try plot_N+/-1) or inputs schema mismatch. Create one alert manually in the TV UI and call alert_list to compare.',
    source: 'rest_api',
  };
}
