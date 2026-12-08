// "Ask AI": answers questions about the dashboard's data with an AI model. The model doesn't see the data up front — it calls
// the read-only lookup tools below (which use the same calculations as the dashboard) and answers from what they return.
// Providers: Google Gemini (GEMINI_API_KEY; has a free tier) or Anthropic Claude (ANTHROPIC_API_KEY). AI_PROVIDER picks one
// when both keys are set; otherwise whichever key is present is used.
const Anthropic = require('@anthropic-ai/sdk');
const { betaTool } = require('@anthropic-ai/sdk/helpers/beta/json-schema');
const metrics = require('./metrics');

const provider = () => process.env.AI_PROVIDER || (process.env.GEMINI_API_KEY ? 'gemini' : process.env.ANTHROPIC_API_KEY ? 'anthropic' : '');
const CLAUDE_MODEL = process.env.AI_MODEL || 'claude-opus-5-5';
// free-tier models, tried in order when one is busy (comma-separated to change, e.g. GEMINI_MODEL=gemini-3.5-flash-lite)
const GEMINI_MODELS = (process.env.GEMINI_MODEL || 'gemini-4-hydrogen,gemini-3.5-flash-lite').split(',').map((m) => m.trim()).filter(Boolean);
let client = null;
const anthropic = () => (client ||= new (Anthropic.default || Anthropic)());
const configured = () => process.env.AI_ENABLED !== '0';
// an error the server turns into a clear message: kind = 'setup' | 'busy' | 'service'
class AIError extends Error { constructor(kind, message) { super(message); this.kind = kind; } }

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, ' ').trim();
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

const SYSTEM = `You answer questions from Evertech IT Infrastructure LLC staff about their sales, CRM, invoicing and renewals, using the data in their Odoo-backed dashboard.

Get every number from the tools; never guess or invent figures, orders, customers or names. If the tools can't answer something, say what's missing.

How the data works:
- Amounts are in AED. Sales, margin and "to invoice" are excluding VAT; invoice, unpaid and overdue amounts are including VAT.
- Sales = confirmed sales orders, dated by when the order was created. Quotations and cancelled orders are never counted.
- Margin comes from product cost in Odoo. Orders flagged without cost count their whole sale as margin, so mention it when they affect an answer.
- "Target" = expected revenue of CRM opportunities whose Expected Closing date falls in the period; "won" = opportunities won in the period.
- Periods are calendar dates (YYYY-MM-DD). Work out dates such as "last month" or "this quarter" from today's date, given with each question.
- Salesperson, team, company and customer names can be partial; the tools match them. If a name matches nothing, the tool says so and lists the options.

Answer in a few sentences or a short list. Use a small table when comparing several items. Lead with the number asked for, give the period you used, and keep tool names and internal field names out of the answer.`;

// one dashboard filter from the tool input: dates, and names → the ids the calculations use
function filterOf(ds, input, today) {
  const year = today.slice(0, 4) + '-01-01';
  const to = isDate(input.to) ? input.to : today, from = isDate(input.from) && input.from <= to ? input.from : year;
  const f = { from, to, today, compare: input.compare === 'last_year' ? 'ly' : 'prev', company: null, team: null, user: null };
  const pick = (list, name, what) => {
    if (!name) return null;
    const n = norm(name);
    const hit = list.find((x) => norm(x.name) === n) || list.find((x) => norm(x.name).includes(n));
    if (!hit) throw new Error(`No ${what} matches "${name}". Known: ${list.map((x) => x.name).join(', ')}`);
    return hit.id;
  };
  f.company = pick(ds.companies, input.company, 'company');
  f.team = pick(ds.teams, input.team, 'sales team');
  f.user = pick(ds.users, input.salesperson, 'salesperson');
  return f;
}
const custMatch = (name) => { const n = norm(name); return (r) => !n || norm(r.partner || r.name).includes(n); };
const cap = (rows, limit) => { const n = Math.min(Math.max(Number(limit) || 25, 1), 200); return { total_rows: rows.length, rows: rows.slice(0, n), truncated: rows.length > n }; };

const period = {
  from: { type: 'string', description: 'Start date YYYY-MM-DD (default: 1 Jan of the current year)' },
  to: { type: 'string', description: 'End date YYYY-MM-DD (default: today)' },
  company: { type: 'string', description: 'Company name (optional)' },
  team: { type: 'string', description: 'Sales team name (optional)' },
  salesperson: { type: 'string', description: 'Salesperson name (optional)' },
};

function tools(ds, today) {
  const json = (v) => JSON.stringify(v);
  return [
    betaTool({
      name: 'sales_summary',
      description: 'Headline numbers for a period: sales, margin (and orders without cost), order count, comparison with the previous period or last year, year-to-date, still to invoice, open CRM pipeline, won deals, win rate, monthly target and achievement, receivables (outstanding/overdue).',
      inputSchema: { type: 'object', properties: { ...period, compare: { type: 'string', enum: ['previous_period', 'last_year'] } }, additionalProperties: false },
      run: async (i) => {
        const d = metrics.compute(ds, filterOf(ds, i, today)), k = d.kpis, t = d.target.total;
        return json({ period: d.period, sales: r2(k.revenue.value), sales_compared: r2(k.revenue.prev), orders: k.orders.value, orders_compared: k.orders.prev,
          margin: r2(k.margin.value), margin_pct: k.margin.value != null && k.revenue.value ? r2((k.margin.value / k.revenue.value) * 100) : null,
          orders_without_cost: k.margin.noCost, ytd: { sales: r2(k.ytd.revenue), sales_last_year: r2(k.ytd.revenuePrev), margin: r2(k.ytd.margin), orders: k.ytd.orders },
          gp_growth_vs_previous_month_pct: k.gpGrowth.value == null ? null : r2(k.gpGrowth.value * 100),
          still_to_invoice: { amount: r2(k.toInvoice.value), orders: k.toInvoice.count, from: k.toInvoice.from },
          crm: { open_pipeline: r2(k.pipeline.value), weighted: r2(k.pipeline.weighted), open_opportunities: k.pipeline.count, won_value: r2(k.won.value), won_deals: k.won.count,
            win_rate_pct: k.winRate.value == null ? null : r2(k.winRate.value * 100), new_leads: k.newLeads.value, overdue_activities: k.overdue.value },
          target: { from: d.target.from, to: d.target.to, target: r2(t.target), won: r2(t.achieved), achievement_pct: t.pct == null ? null : r2(t.pct * 100), still_open: r2(t.open), lost: r2(t.lost) },
          receivables: d.receivables.available ? { outstanding: r2(d.receivables.outstanding), overdue: r2(d.receivables.overdue), overdue_invoices: d.receivables.overdueCount } : 'not available' });
      },
    }),
    betaTool({
      name: 'sales_breakdown',
      description: 'Sales, margin and order count in a period grouped by customer, salesperson, sales team or month.',
      inputSchema: { type: 'object', properties: { ...period, by: { type: 'string', enum: ['customer', 'salesperson', 'team', 'month'] }, limit: { type: 'integer' } }, required: ['by'], additionalProperties: false },
      run: async (i) => {
        const d = metrics.details(ds, filterOf(ds, i, today), 'period');
        const src = { customer: d.byCustomer, salesperson: d.bySalesperson, team: d.byTeam, month: d.byMonth.map((m) => ({ name: m.month, ...m })) }[i.by];
        return json({ from: d.from, to: d.to, total_sales: r2(d.total.revenue), ...cap(src.map((r) => ({ name: r.name, sales: r2(r.value), margin: r2(r.margin), orders: r.orders })), i.limit || 50) });
      },
    }),
    betaTool({
      name: 'list_sales_orders',
      description: 'Confirmed sales orders in a period (newest first) with SO number, date, customer, salesperson, team, sales, margin, invoice status and whether the order has no cost in Odoo. Filter by customer name, minimum amount, or orders without cost.',
      inputSchema: { type: 'object', properties: { ...period, customer: { type: 'string' }, min_amount: { type: 'number' }, without_cost_only: { type: 'boolean' }, limit: { type: 'integer' } }, additionalProperties: false },
      run: async (i) => {
        const d = metrics.details(ds, filterOf(ds, i, today), 'period');
        const rows = d.orders.filter(custMatch(i.customer)).filter((o) => !i.min_amount || o.amount >= i.min_amount).filter((o) => !i.without_cost_only || o.noCost)
          .map((o) => ({ so: o.name, date: o.date, customer: o.partner, salesperson: o.user, team: o.team, sales: r2(o.amount), margin: r2(o.margin), no_cost: o.noCost || undefined, invoice_status: o.invoiceStatus }));
        return json({ from: d.from, to: d.to, ...cap(rows, i.limit) });
      },
    }),
    betaTool({
      name: 'invoicing_status',
      description: 'Sales orders created since 1 Jan that are not settled: still to invoice (not or partly invoiced), draft invoices not posted, or invoiced but unpaid / overdue. Each with what is left to invoice (excl. VAT), unpaid and overdue amounts (incl. VAT), days overdue and its invoices. Also totals per status.',
      inputSchema: { type: 'object', properties: { company: period.company, team: period.team, salesperson: period.salesperson, customer: { type: 'string' },
        status: { type: 'string', enum: ['all', 'not_invoiced', 'partly_invoiced', 'draft_invoice', 'invoiced_not_due', 'overdue'] }, limit: { type: 'integer' } }, additionalProperties: false },
      run: async (i) => {
        const d = metrics.invoiceDetails(ds, filterOf(ds, i, today));
        const want = { not_invoiced: (r) => r.invoicing === 'not', partly_invoiced: (r) => r.invoicing === 'partial', draft_invoice: (r) => r.invoices.some((v) => v.state === 'draft'),
          invoiced_not_due: (r) => r.invoicing === 'full' && r.payment === 'unpaid', overdue: (r) => r.payment === 'overdue' }[i.status] || (() => true);
        const rows = d.orders.filter((r) => !r.older).filter(want).filter(custMatch(i.customer)).map((r) => ({ so: r.name, date: r.date, customer: r.partner, salesperson: r.user,
          order_total: r2(r.amount), to_invoice: r2(r.toInvoice), invoicing: r.invoicing, payment: r.payment, unpaid: r2(r.unpaid), days_overdue: r.overdueDays || undefined,
          invoices: r.invoices.map((v) => `${v.name} ${v.state === 'draft' ? 'draft' : v.paid ? 'paid' : v.overdue ? 'overdue ' + v.overdue + 'd' : 'unpaid'}`).join('; ') }));
        return json({ since: d.from, totals: d.total, orders_per_status: d.statuses, older_orders_still_to_invoice: d.older, ...cap(rows, i.limit) });
      },
    }),
    betaTool({
      name: 'receivables',
      description: 'Posted customer invoices and credit notes not fully paid, as of today (any date): per customer (outstanding, overdue, oldest days overdue) or as an invoice list (number, date, customer PO, SO, product, outstanding, due date, days overdue).',
      inputSchema: { type: 'object', properties: { company: period.company, team: period.team, salesperson: period.salesperson, customer: { type: 'string' },
        view: { type: 'string', enum: ['by_customer', 'invoices'] }, overdue_only: { type: 'boolean' }, min_days_overdue: { type: 'integer' }, limit: { type: 'integer' } }, additionalProperties: false },
      run: async (i) => {
        const d = metrics.receivablesDetails(ds, filterOf(ds, i, today));
        if (!d.available) return json({ error: d.error || 'Invoices are not available for the dashboard user in Odoo.' });
        if (i.view === 'invoices') {
          const rows = d.invoices.filter(custMatch(i.customer)).filter((r) => (!i.overdue_only || r.overdue > 0) && (!i.min_days_overdue || r.overdue >= i.min_days_overdue))
            .sort((a, b) => b.overdue - a.overdue).map((r) => ({ invoice: r.name, type: r.type, date: r.date, customer: r.partner, customer_po: r.ref || undefined, so: r.so || undefined,
              product: r.product, outstanding: r2(r.residual), due: r.due, days_overdue: r.overdue, salesperson: r.user }));
          return json({ as_of: d.today, totals: d.total, ...cap(rows, i.limit) });
        }
        const rows = d.customers.filter(custMatch(i.customer)).filter((c) => (!i.overdue_only || c.overdue > 0) && (!i.min_days_overdue || c.oldest >= i.min_days_overdue))
          .map((c) => ({ customer: c.name, invoices: c.count, outstanding: r2(c.outstanding), overdue: r2(c.overdue), oldest_days_overdue: c.oldest, next_due: c.nextDue }));
        return json({ as_of: d.today, totals: d.total, ages: d.ages, ...cap(rows, i.limit) });
      },
    }),
    betaTool({
      name: 'crm_opportunities',
      description: 'CRM opportunities planned to close in a period (Expected Closing date) with stage, probability, expected revenue, status (won, open, past expected date, lost) and linked sales orders; plus deals won in the period that were planned for another month; plus target per salesperson.',
      inputSchema: { type: 'object', properties: { ...period, customer: { type: 'string' }, status: { type: 'string', enum: ['all', 'won', 'open', 'late', 'lost'] }, limit: { type: 'integer' } }, additionalProperties: false },
      run: async (i) => {
        const d = metrics.targetDetails(ds, filterOf(ds, i, today));
        const st = i.status && i.status !== 'all' ? (r) => (i.status === 'open' ? r.status === 'open' || r.status === 'late' : r.status === i.status) : () => true;
        const row = (r) => ({ opportunity: r.name, customer: r.partner, salesperson: r.user, stage: r.stage, probability: r.probability, expected: r2(r.expected),
          expected_closing: r.deadline, closed: r.closed || undefined, status: r.status, sales_orders: r.orders.map((o) => o.name).join(', ') || undefined });
        return json({ from: d.from, to: d.to, total: d.total, by_salesperson: d.bySalesperson.map((p) => ({ name: p.name, target: r2(p.target), won: r2(p.achieved), pct: p.pct == null ? null : r2(p.pct * 100) })),
          planned: cap(d.planned.filter(st).filter(custMatch(i.customer)).map(row), i.limit), won_outside_target: d.unplanned.filter(custMatch(i.customer)).slice(0, 25).map(row) });
      },
    }),
    betaTool({
      name: 'renewals',
      description: 'AMC contracts and software licences (Microsoft, Fortinet…) that expired in the last 120 days or expire in the next 60, with customer, expiry, days left, value and whether a renewal order exists.',
      inputSchema: { type: 'object', properties: { company: period.company, team: period.team, salesperson: period.salesperson, kind: { type: 'string', enum: ['amc', 'licenses'] }, customer: { type: 'string' } }, required: ['kind'], additionalProperties: false },
      run: async (i) => {
        const d = metrics.compute(ds, filterOf(ds, i, today)), x = i.kind === 'amc' ? d.amc : d.licenses;
        const rows = x.rows.filter(custMatch(i.customer)).map((r) => ({ so: r.name, customer: r.partner, salesperson: r.user, vendor: r.vendor, products: r.products?.join(', '),
          start: r.start, expiry: r.expiry, days_left: r.daysLeft, value: r2(r.amount), renewed_by: r.renewedBy || undefined }));
        return json({ expired_not_renewed: x.overdue, due_30_days: x.due30, due_31_60_days: x.due60, value_at_stake: r2(x.valueAtRisk), ...cap(rows, 100) });
      },
    }),
    betaTool({
      name: 'lookup_names',
      description: 'The companies, sales teams and salespeople known to the dashboard.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => json({ companies: ds.companies.map((c) => c.name), teams: ds.teams.map((t) => t.name), salespeople: ds.users.map((u) => u.name) }),
    }),
  ];
}

/**
 * Answer one question. history: earlier turns as [{ role: 'user' | 'assistant', text }] (plain text only).
 * Returns { answer, used: [tool names] }.
 */
async function ask(ds, question, history, today) {
  const used = [];
  const ts = tools(ds, today).map((t) => ({ ...t, run: async (input) => { used.push(t.name); try { return await t.run(input); } catch (e) { return JSON.stringify({ error: e.message }); } } }));
  const messages = [
    ...history.slice(-10).map((h) => ({ role: h.role === 'assistant' ? 'assistant' : 'user', content: String(h.text).slice(0, 4000) })),
    { role: 'user', content: `Today is ${today} (Asia/Dubai).\n\n${question}` },
  ];
  const p = provider();
  if (!p) throw new AIError('setup', 'Ask AI is not set up yet: add GEMINI_API_KEY (free) or ANTHROPIC_API_KEY to the server settings.');
  const answer = p === 'gemini' ? await askGemini(ts, messages) : await askClaude(ts, messages);
  return { answer: answer || 'I couldn’t find an answer in the dashboard data.', used: [...new Set(used)] };
}

// ---- Google Gemini (REST generateContent with function calling) ----
// Gemini takes a subset of JSON Schema: keep type / description / properties / items / enum / required only.
function geminiSchema(s) {
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const k of ['type', 'description', 'enum', 'required']) if (s[k] !== undefined) out[k] = s[k];
  if (s.items) out.items = geminiSchema(s.items);
  if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, geminiSchema(v)]));
  return out;
}
async function askGemini(ts, messages) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new AIError('setup', 'Ask AI is not set up yet: add GEMINI_API_KEY to the server settings.');
  const decls = ts.map((t) => {
    const d = { name: t.name, description: t.description };
    if (Object.keys(t.input_schema?.properties || {}).length) d.parameters = geminiSchema(t.input_schema);
    return d;
  });
  const byName = Object.fromEntries(ts.map((t) => [t.name, t]));
  const contents = messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  const call = (model) => fetch(`${process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com'}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: SYSTEM }] }, contents, tools: [{ functionDeclarations: decls }] }),
    signal: AbortSignal.timeout(90000),
  });
  // Google's free models are sometimes overloaded (503) or out of quota (429): wait and retry, and on the first step move on to
  // the next model in the list. Once a model has answered, the rest of the question stays on it (its replies carry signatures for it).
  let model = null;
  const request = async () => {
    const candidates = model ? [model] : GEMINI_MODELS;
    let last = null;
    for (const m of candidates) {
      for (let attempt = 0; attempt < (model ? 3 : 2); attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 1500 * attempt));
        let res;
        try { res = await call(m); } catch (e) { last = { status: 0, message: e.name === 'TimeoutError' ? 'timed out' : e.message }; continue; }
        const j = await res.json().catch(() => ({}));
        if (res.ok) { model = m; return j; }
        last = { status: res.status, message: j.error?.message || String(res.status) };
        if (res.status === 400 && /api key/i.test(last.message) || res.status === 401 || res.status === 403) throw new AIError('setup', `Gemini didn't accept the API key: ${last.message}`);
        if (![429, 500, 503, 504].includes(res.status)) throw new AIError('service', `Google Gemini returned an error (${res.status}): ${last.message}`);
        if (res.status === 429) break;   // out of quota: retrying the same model won't help, try the next one
      }
    }
    if (last?.status === 429) throw new AIError('busy', 'The free Gemini limit is used up for now. Try again in a minute (daily limits reset at midnight US Pacific time).');
    if (last?.status === 0) throw new AIError('service', `Couldn't reach Google Gemini (${last.message}).`);
    throw new AIError('busy', 'Google\'s free AI models are busy right now. Please try again in a minute.');
  };
  for (let step = 0; step < 10; step++) {
    const j = await request();
    const content = j.candidates?.[0]?.content;
    if (!content) return j.promptFeedback?.blockReason || j.candidates?.[0]?.finishReason === 'SAFETY' ? "Sorry, I can't help with that question." : '';
    const calls = (content.parts || []).filter((p) => p.functionCall);
    if (!calls.length) return (content.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join('').trim();
    contents.push(content);   // sent back unchanged (it may carry thought signatures Gemini needs)
    const parts = [];
    for (const { functionCall: fc } of calls) {
      const t = byName[fc.name];
      const out = t ? await t.run(fc.args || {}) : JSON.stringify({ error: `Unknown tool ${fc.name}` });
      let result; try { result = JSON.parse(out); } catch { result = out; }
      parts.push({ functionResponse: { name: fc.name, response: { result }, ...(fc.id ? { id: fc.id } : {}) } });
    }
    contents.push({ role: 'user', parts });
  }
  return 'That question needed too many look-ups. Try asking it more specifically.';
}

// ---- Anthropic Claude (SDK tool runner) ----
async function askClaude(ts, messages) {
  const final = await anthropic().beta.messages.toolRunner({
    model: CLAUDE_MODEL,
    max_tokens: 16000,
    output_config: { effort: 'medium' },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',                      // if Claude declines, the API retries on a fallback model in the same call
    cache_control: { type: 'ephemeral' },      // tools + instructions are the same on every question, so they're cached
    system: SYSTEM,
    tools: ts,
    messages,
    max_iterations: 10,
  });
  if (final.stop_reason === 'refusal') return "Sorry, I can't help with that question.";
  return final.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
}

module.exports = { ask, configured, provider, tools, AIError, Anthropic: Anthropic.default || Anthropic };
