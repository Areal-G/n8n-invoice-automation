// n8n Code node "Review message" (run once for all items).
// An invoice that cannot be posted at all (unreadable, a required field missing, vendor not mapped) gets one
// Slack message saying exactly what is wrong and what to do. There is no Approve button: there is nothing to post.
const d = $('Decide route').first().json;
const s = d.summary || {};
const what = [s.vendor, s.invoiceNumber, s.total != null ? `${s.currency || ''} ${Number(s.total).toFixed(2)}`.trim() : null]
  .filter(Boolean).join(', ') || 'unreadable document';
const unknownVendor = d.issues.some((x) => x.code === 'unknown_vendor');
const next = unknownVendor
  ? 'Add the vendor to the vendors table with its QuickBooks id, then replay this invoice (docs/runbook.md).'
  : 'Please enter it in QuickBooks by hand, or ask the supplier for a readable PDF.';

return [{
  json: {
    slack: {
      text: [
        `Invoice #${d.invoiceId} needs review (${what}), file ${s.file || '?'}:`,
        ...d.issues.map((x) => `• ${x.message}`),
        next,
      ].join('\n'),
      unfurl_links: false,
    },
  },
}];
