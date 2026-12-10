// n8n Code node "Approval message" / "Reminder message" (run once for all items).
// Builds the Slack message that asks a person to approve or reject one invoice.
// kind = request | reminder | escalation (escalations go to the escalation channel).
// The buttons open this run's resume URL. n8n signs it per execution (?signature=...) and rejects any other
// token with 401, so the link itself is the credential: it is only ever posted to the approvers' channel.
// Buttons (not plain links) because Slack never unfurls button URLs, so a link preview cannot approve anything.
const config = $('Config').first().json;
const inv = $('Load invoice').first().json;
const state = $input.first().json;
const kind = state.kind || 'request';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const money = (v) => Number(v).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const link = (decision) => `${$execution.resumeUrl}${$execution.resumeUrl.includes('?') ? '&' : '?'}decision=${decision}`;

const title = {
  request: 'Invoice needs approval',
  reminder: `Reminder: invoice still waiting for approval (${state.reminders})`,
  escalation: `Escalation: no decision after ${Math.max(0, (state.reminders || 1) - 1)} reminder(s)`,
}[kind];

const issues = (inv.issues || []).map((x) => `• ${esc(x.message)}`).join('\n') || '• (no issues recorded)';
const lines = (inv.lines || []).slice(0, 15).map((l) => {
  const match = l.match_method === 'sku' ? `→ ${esc(l.catalog_sku)}`
    : l.match_method === 'description' ? `→ ${esc(l.catalog_sku)} (by description, ${Math.round(l.match_score * 100)}%)`
      : '→ no catalog match';
  return `${l.line_no}. ${esc([l.sku, l.description].filter(Boolean).join(' '))}: ${Number(l.quantity)} x ${money(l.unit_price)} = ${money(l.amount)} ${match}`;
});
if ((inv.lines || []).length > 15) lines.push(`… and ${inv.lines.length - 15} more line(s)`);

const headline = `${inv.vendor_name || 'Unknown vendor'} ${inv.invoice_number || ''}, ${inv.currency || ''} ${inv.total == null ? '?' : money(inv.total)}`.replace(/\s+/g, ' ').trim();

return [{
  json: {
    kind,
    slackUrl: kind === 'escalation' ? (config.slackEscalationWebhookUrl || config.slackWebhookUrl) : config.slackWebhookUrl,
    slack: {
      text: `${title}: ${headline}`,
      unfurl_links: false,
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: title.slice(0, 150) } },
        {
          type: 'section',
          fields: [
            { type: 'mrkdwn', text: `*Vendor*\n${esc(inv.vendor_name || '?')}` },
            { type: 'mrkdwn', text: `*Invoice*\n${esc(inv.invoice_number || '?')} (#${inv.id})` },
            { type: 'mrkdwn', text: `*Total*\n${esc(inv.currency || '')} ${inv.total == null ? '?' : money(inv.total)}` },
            { type: 'mrkdwn', text: `*Dates*\n${esc(inv.issue_date || '?')}, due ${esc(inv.due_date || '?')}` },
          ],
        },
        { type: 'section', text: { type: 'mrkdwn', text: `*Why a person is needed*\n${issues}`.slice(0, 3000) } },
        { type: 'section', text: { type: 'mrkdwn', text: `*Lines*\n${lines.join('\n')}`.slice(0, 3000) } },
        {
          type: 'actions',
          elements: [
            { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Approve and post' }, url: link('approve'), action_id: 'approve' },
            { type: 'button', style: 'danger', text: { type: 'plain_text', text: 'Reject' }, url: link('reject'), action_id: 'reject' },
          ],
        },
        { type: 'context', elements: [{ type: 'mrkdwn', text: `File ${esc(inv.file_name)}${inv.sender ? ` from ${esc(inv.sender)}` : ''}. The first decision wins; later clicks change nothing.` }] },
      ],
    },
  },
}];
