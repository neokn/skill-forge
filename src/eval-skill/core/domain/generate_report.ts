/** Domain: pure HTML-template rendering logic for `generate_report.ts`.
 * Port of the relevant half of `generate_report.py` — everything that
 * touches only its in-memory arguments, never a file or `console`. Moved
 * verbatim from the flat `generate_report.ts` (behavior-pinned; do not
 * "improve").
 *
 * Takes the JSON output from run_loop.py/`run_loop.ts` and generates a
 * visual HTML report showing each description attempt with a check/x for
 * each test case. Distinguishes between train and test queries.
 *
 * `generateHtml` is a public export: `run_loop.py`'s `main()` imports
 * `generate_html` directly (not through the CLI), and the TS port of
 * run_loop (T15) does the same with `generateHtml` — imported straight from
 * this domain module (or via `composition/generate_report.ts`'s `export *`
 * re-export). Its signature mirrors the Python one positionally: `(data,
 * autoRefresh = false, skillName = "")`. */

/** The loop-output payload is handled exactly like Python's dict: loose
 * key access with `.get()` presence semantics (a present-but-null value is
 * returned, never the default — only an *absent* key falls back). */
export type ReportData = Record<string, unknown>;

/** True for a plain JSON object (not an array, not null) — the shapes this
 * module treats as "dict-like". */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python's `type(x).__name__`, only as complete as this module's error
 * messages need. */
function pyTypeNameLite(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (Array.isArray(value)) return "list";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return "int";
  if (typeof value === "string") return "str";
  if (typeof value === "object") return "dict";
  return typeof value;
}

/** Python `dict.get(key, default)`: the default is only used when `key` is
 * ABSENT — a present key mapped to `null` is returned as `null`, never the
 * default. Throws (mirroring Python's `AttributeError: '<type>' object has
 * no attribute 'get'`) when `obj` isn't a mapping, since every real crash
 * path in the source data going through `.get()` on a list/string/number
 * is a genuine bug in the caller's JSON, not something to paper over. */
function pyGet(obj: unknown, key: string, dflt: unknown = null): unknown {
  if (!isPlainObject(obj)) {
    throw new TypeError(`'${pyTypeNameLite(obj)}' object has no attribute 'get'`);
  }
  return key in obj ? obj[key] : dflt;
}

/** Python subscript access `obj[key]`: throws (mirroring `KeyError`) when
 * the key is absent, and (mirroring `TypeError: ... is not subscriptable`)
 * when `obj` isn't a mapping. Used for the handful of places the Python
 * source indexes a result dict directly instead of calling `.get()` (e.g.
 * `r["query"]`), which is a deliberate "this field is required" crash. */
function requireKey(obj: unknown, key: string): unknown {
  if (!isPlainObject(obj)) {
    throw new TypeError(`'${pyTypeNameLite(obj)}' object is not subscriptable`);
  }
  if (!(key in obj)) {
    throw new Error(`KeyError: '${key}'`);
  }
  return obj[key];
}

/** Python iteration `for x in value`: throws (mirroring `TypeError: '<type>'
 * object is not iterable`) unless `value` is a list. */
function pyIterable(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`'${pyTypeNameLite(value)}' object is not iterable`);
  }
  return value as Record<string, unknown>[];
}

/** Python truthiness for the value shapes this report sees (None, "", 0,
 * False, [], and non-empty values). JS's own falsiness agrees on
 * everything except empty arrays (`[]` is truthy in JS, falsy in Python
 * when it stands for an empty list) — that's the one case this function
 * corrects for. */
function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

/** Python `str(x)` for the value shapes that get interpolated directly
 * (unescaped) into the report: None -> "None", True/False -> "True"/
 * "False", everything else via its own string form. Numbers are the one
 * documented gap: Python's `str()` renders `3` and `3.0` differently, but
 * once a JSON literal has gone through `JSON.parse` (same as Python's
 * `json.loads` collapsing into a single `number`/`float` type from the
 * caller's perspective) there is no reliable way to recover "the literal
 * had a decimal point" — see the report's concerns section. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  return String(value);
}

/** Python `html.escape(s, quote=True)` — same replacements, same order
 * (`&` first, so it doesn't double-escape entities introduced by the later
 * replacements). Throws naturally (TypeError, no `.replaceAll` on
 * non-strings) when `s` isn't a string, mirroring Python's
 * `AttributeError` when `html.escape` is handed a non-str value (e.g. a
 * present-but-`null` description field). */
function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

interface QueryInfo {
  query: string;
  should_trigger: boolean;
}

/** Python `max(items, key=...)`: first-max-wins on ties, throws (mirroring
 * `ValueError: max() arg is an empty sequence`) on an empty list. Real
 * run_loop.py output always has at least one history entry by the time a
 * report is rendered, so this only fires for hand-fed/malformed JSON —
 * matching Python's own crash there is the point (see global constraint:
 * "與 py 衝突時以 py 為準"), not a defensive nicety. */
function pyMax<T>(items: T[], key: (item: T) => number): T {
  if (items.length === 0) {
    throw new Error("max() arg is an empty sequence");
  }
  let best = items[0]!;
  let bestKey = key(best);
  for (let i = 1; i < items.length; i++) {
    const item = items[i]!;
    const k = key(item);
    if (k > bestKey) {
      best = item;
      bestKey = k;
    }
  }
  return best;
}

/** `aggregate_runs()`: correct/total runs across all retries for a list of
 * per-query results. */
function aggregateRuns(results: Record<string, unknown>[]): [correct: number, total: number] {
  let correct = 0;
  let total = 0;
  for (const r of results) {
    const runs = pyGet(r, "runs", 0) as number;
    const triggers = pyGet(r, "triggers", 0) as number;
    total += runs;
    if (truthy(pyGet(r, "should_trigger", true))) {
      correct += triggers;
    } else {
      correct += runs - triggers;
    }
  }
  return [correct, total];
}

/** `score_class()`: >=0.8 -> good, >=0.5 -> ok, else bad (including
 * total === 0). */
function scoreClass(correct: number, total: number): string {
  if (total > 0) {
    const ratio = correct / total;
    if (ratio >= 0.8) return "score-good";
    if (ratio >= 0.5) return "score-ok";
  }
  return "score-bad";
}

/** `generate_html()`: HTML report from loop output data. If `autoRefresh`
 * is true, adds a meta refresh tag. Signature and positional order mirror
 * the Python function exactly (`data`, `autoRefresh = false`,
 * `skillName = ""`), since run_loop.py's port calls this positionally
 * with `autoRefresh` set true for the in-progress "live" report. */
export function generateHtml(data: ReportData, autoRefresh = false, skillName = ""): string {
  const history = pyIterable(pyGet(data, "history", []));
  const titlePrefix = skillName ? escapeHtml(skillName + " — ") : "";

  // Get all unique queries from train and test sets, with should_trigger info
  const trainQueries: QueryInfo[] = [];
  const testQueries: QueryInfo[] = [];
  if (truthy(history)) {
    const first = history[0]!;
    const firstTrain = pyIterable(pyGet(first, "train_results", pyGet(first, "results", [])));
    for (const r of firstTrain) {
      trainQueries.push({
        query: requireKey(r, "query") as string,
        should_trigger: truthy(pyGet(r, "should_trigger", true)),
      });
    }
    if (truthy(pyGet(first, "test_results"))) {
      const firstTest = pyIterable(pyGet(first, "test_results", []));
      for (const r of firstTest) {
        testQueries.push({
          query: requireKey(r, "query") as string,
          should_trigger: truthy(pyGet(r, "should_trigger", true)),
        });
      }
    }
  }

  const refreshTag = autoRefresh ? '    <meta http-equiv="refresh" content="5">\n' : "";

  const htmlParts: string[] = [
    `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
${refreshTag}    <title>${titlePrefix}Skill Description Optimization</title>
    <style>
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            max-width: 100%;
            margin: 0 auto;
            padding: 20px;
            background: #faf9f5;
            color: #141413;
        }
        h1 { color: #141413; }
        .explainer {
            background: white;
            padding: 15px;
            border-radius: 6px;
            margin-bottom: 20px;
            border: 1px solid #e8e6dc;
            color: #b0aea5;
            font-size: 0.875rem;
            line-height: 1.6;
        }
        .summary {
            background: white;
            padding: 15px;
            border-radius: 6px;
            margin-bottom: 20px;
            border: 1px solid #e8e6dc;
        }
        .summary p { margin: 5px 0; }
        .best { color: #788c5d; font-weight: bold; }
        .table-container {
            overflow-x: auto;
            width: 100%;
        }
        table {
            border-collapse: collapse;
            background: white;
            border: 1px solid #e8e6dc;
            border-radius: 6px;
            font-size: 12px;
            min-width: 100%;
        }
        th, td {
            padding: 8px;
            text-align: left;
            border: 1px solid #e8e6dc;
            white-space: normal;
            word-wrap: break-word;
        }
        th {
            background: #141413;
            color: #faf9f5;
            font-weight: 500;
        }
        th.test-col {
            background: #6a9bcc;
        }
        th.query-col { min-width: 200px; }
        td.description {
            font-family: monospace;
            font-size: 11px;
            word-wrap: break-word;
            max-width: 400px;
        }
        td.result {
            text-align: center;
            font-size: 16px;
            min-width: 40px;
        }
        td.test-result {
            background: #f0f6fc;
        }
        .pass { color: #788c5d; }
        .fail { color: #c44; }
        .rate {
            font-size: 9px;
            color: #b0aea5;
            display: block;
        }
        tr:hover { background: #faf9f5; }
        .score {
            display: inline-block;
            padding: 2px 6px;
            border-radius: 4px;
            font-weight: bold;
            font-size: 11px;
        }
        .score-good { background: #eef2e8; color: #788c5d; }
        .score-ok { background: #fef3c7; color: #d97706; }
        .score-bad { background: #fceaea; color: #c44; }
        .train-label { color: #b0aea5; font-size: 10px; }
        .test-label { color: #6a9bcc; font-size: 10px; font-weight: bold; }
        .best-row { background: #f5f8f2; }
        th.positive-col { border-bottom: 3px solid #788c5d; }
        th.negative-col { border-bottom: 3px solid #c44; }
        th.test-col.positive-col { border-bottom: 3px solid #788c5d; }
        th.test-col.negative-col { border-bottom: 3px solid #c44; }
        .legend { display: flex; gap: 20px; margin-bottom: 10px; font-size: 13px; align-items: center; }
        .legend-item { display: flex; align-items: center; gap: 6px; }
        .legend-swatch { width: 16px; height: 16px; border-radius: 3px; display: inline-block; }
        .swatch-positive { background: #141413; border-bottom: 3px solid #788c5d; }
        .swatch-negative { background: #141413; border-bottom: 3px solid #c44; }
        .swatch-test { background: #6a9bcc; }
        .swatch-train { background: #141413; }
    </style>
</head>
<body>
    <h1>${titlePrefix}Skill Description Optimization</h1>
    <div class="explainer">
        <strong>Optimizing your skill's description.</strong> This page updates automatically as Claude tests different versions of your skill's description. Each row is an iteration — a new description attempt. The columns show test queries: green checkmarks mean the skill triggered correctly (or correctly didn't trigger), red crosses mean it got it wrong. The "Train" score shows performance on queries used to improve the description; the "Test" score shows performance on held-out queries the optimizer hasn't seen. When it's done, Claude will apply the best-performing description to your skill.
    </div>
`,
  ];

  // Summary section
  const bestTestScore = pyGet(data, "best_test_score");
  htmlParts.push(`
    <div class="summary">
        <p><strong>Original:</strong> ${escapeHtml(pyGet(data, "original_description", "N/A") as string)}</p>
        <p class="best"><strong>Best:</strong> ${escapeHtml(pyGet(data, "best_description", "N/A") as string)}</p>
        <p><strong>Best Score:</strong> ${pyStr(pyGet(data, "best_score", "N/A"))} ${truthy(bestTestScore) ? "(test)" : "(train)"}</p>
        <p><strong>Iterations:</strong> ${pyStr(pyGet(data, "iterations_run", 0))} | <strong>Train:</strong> ${pyStr(pyGet(data, "train_size", "?"))} | <strong>Test:</strong> ${pyStr(pyGet(data, "test_size", "?"))}</p>
    </div>
`);

  // Legend
  htmlParts.push(`
    <div class="legend">
        <span style="font-weight:600">Query columns:</span>
        <span class="legend-item"><span class="legend-swatch swatch-positive"></span> Should trigger</span>
        <span class="legend-item"><span class="legend-swatch swatch-negative"></span> Should NOT trigger</span>
        <span class="legend-item"><span class="legend-swatch swatch-train"></span> Train</span>
        <span class="legend-item"><span class="legend-swatch swatch-test"></span> Test</span>
    </div>
`);

  // Table header
  htmlParts.push(`
    <div class="table-container">
    <table>
        <thead>
            <tr>
                <th>Iter</th>
                <th>Train</th>
                <th>Test</th>
                <th class="query-col">Description</th>
`);

  // Add column headers for train queries
  for (const qinfo of trainQueries) {
    const polarity = qinfo.should_trigger ? "positive-col" : "negative-col";
    htmlParts.push(`                <th class="${polarity}">${escapeHtml(qinfo.query)}</th>\n`);
  }

  // Add column headers for test queries (different color)
  for (const qinfo of testQueries) {
    const polarity = qinfo.should_trigger ? "positive-col" : "negative-col";
    htmlParts.push(
      `                <th class="test-col ${polarity}">${escapeHtml(qinfo.query)}</th>\n`,
    );
  }

  htmlParts.push(`            </tr>
        </thead>
        <tbody>
`);

  // Find best iteration for highlighting
  let bestIter: unknown;
  if (testQueries.length > 0) {
    bestIter = pyGet(
      pyMax(history, (h) => {
        const value = pyGet(h, "test_passed");
        return truthy(value) ? (value as number) : 0;
      }),
      "iteration",
    );
  } else {
    bestIter = pyGet(
      pyMax(history, (h) => pyGet(h, "train_passed", pyGet(h, "passed", 0)) as number),
      "iteration",
    );
  }

  // Add rows for each iteration
  for (const h of history) {
    const iteration = pyGet(h, "iteration", "?");
    const description = pyGet(h, "description", "") as string;
    const trainResults = pyIterable(pyGet(h, "train_results", pyGet(h, "results", [])));
    const testResultsRaw = pyGet(h, "test_results", []);
    const testResults = truthy(testResultsRaw) ? pyIterable(testResultsRaw) : [];

    // Create lookups for results by query
    const trainByQuery = new Map(trainResults.map((r) => [requireKey(r, "query") as string, r]));
    const testByQuery = new Map(testResults.map((r) => [requireKey(r, "query") as string, r]));

    const [trainCorrect, trainRuns] = aggregateRuns(trainResults);
    const [testCorrect, testRuns] = aggregateRuns(testResults);

    const trainClass = scoreClass(trainCorrect, trainRuns);
    const testClass = scoreClass(testCorrect, testRuns);

    const rowClass = iteration === bestIter ? "best-row" : "";

    htmlParts.push(`            <tr class="${rowClass}">
                <td>${pyStr(iteration)}</td>
                <td><span class="score ${trainClass}">${trainCorrect}/${trainRuns}</span></td>
                <td><span class="score ${testClass}">${testCorrect}/${testRuns}</span></td>
                <td class="description">${escapeHtml(description)}</td>
`);

    // Add result for each train query
    for (const qinfo of trainQueries) {
      const r = trainByQuery.get(qinfo.query) ?? {};
      const didPass = truthy(pyGet(r, "pass", false));
      const triggers = pyGet(r, "triggers", 0);
      const runs = pyGet(r, "runs", 0);

      const icon = didPass ? "✓" : "✗";
      const cssClass = didPass ? "pass" : "fail";

      htmlParts.push(
        `                <td class="result ${cssClass}">${icon}<span class="rate">${pyStr(triggers)}/${pyStr(runs)}</span></td>\n`,
      );
    }

    // Add result for each test query (with different background)
    for (const qinfo of testQueries) {
      const r = testByQuery.get(qinfo.query) ?? {};
      const didPass = truthy(pyGet(r, "pass", false));
      const triggers = pyGet(r, "triggers", 0);
      const runs = pyGet(r, "runs", 0);

      const icon = didPass ? "✓" : "✗";
      const cssClass = didPass ? "pass" : "fail";

      htmlParts.push(
        `                <td class="result test-result ${cssClass}">${icon}<span class="rate">${pyStr(triggers)}/${pyStr(runs)}</span></td>\n`,
      );
    }

    htmlParts.push("            </tr>\n");
  }

  htmlParts.push(`        </tbody>
    </table>
    </div>
`);

  htmlParts.push(`
</body>
</html>
`);

  return htmlParts.join("");
}
