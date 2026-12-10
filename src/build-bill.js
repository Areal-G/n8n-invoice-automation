// n8n Code node "Build bill" (run once for all items).
// Builds the QuickBooks Online Bill for one invoice that has been approved (by the rules or by a person).
//   - lines matched to the catalog  -> ItemBasedExpenseLineDetail with the catalog item's QuickBooks id
//   - lines that matched nothing    -> AccountBasedExpenseLineDetail on the default expense account
//   - sales tax charged by the supplier -> one line on the tax account
//   - a person approved an invoice whose lines do not add up -> one adjustment line, so the bill equals the
//     amount the supplier asks for, and the difference is visible in QuickBooks instead of hidden in a line
// requestId is stable per invoice: QuickBooks answers a repeated requestid with the first result instead of
// creating a second bill, so a retry after a crash cannot double-post.
const config = $('Config').first().json;

const cents = (n) => Math.round(Number(n) * 100);
const amount = (c) => c / 100;

return $input.all().map((item, i) => {
  const inv = item.json;
  const lines = [];
  for (const l of inv.lines || []) {
    const description = [l.sku, l.description].filter(Boolean).join(' ').slice(0, 4000);
    if (l.qbo_item_id) {
      const detail = { ItemRef: { value: String(l.qbo_item_id) } };
      if (Number(l.quantity) > 0) {
        detail.Qty = Number(l.quantity);
        detail.UnitPrice = Number(l.unit_price);
      }
      lines.push({ DetailType: 'ItemBasedExpenseLineDetail', Amount: amount(cents(l.amount)), Description: description, ItemBasedExpenseLineDetail: detail });
    } else {
      lines.push({
        DetailType: 'AccountBasedExpenseLineDetail', Amount: amount(cents(l.amount)), Description: description,
        AccountBasedExpenseLineDetail: { AccountRef: { value: String(config.qboExpenseAccountId) } },
      });
    }
  }
  const tax = inv.tax === null ? 0 : cents(inv.tax);
  if (tax !== 0) {
    lines.push({
      DetailType: 'AccountBasedExpenseLineDetail', Amount: amount(tax), Description: 'Sales tax charged by the supplier',
      AccountBasedExpenseLineDetail: { AccountRef: { value: String(config.qboTaxAccountId) } },
    });
  }
  const difference = cents(inv.total) - lines.reduce((s, l) => s + cents(l.Amount), 0);
  if (difference !== 0) {
    lines.push({
      DetailType: 'AccountBasedExpenseLineDetail', Amount: amount(difference),
      Description: `Adjustment: the invoice total differs from its lines by ${amount(difference).toFixed(2)} (approved by ${inv.decided_by || 'a person'})`,
      AccountBasedExpenseLineDetail: { AccountRef: { value: String(config.qboExpenseAccountId) } },
    });
  }

  const bill = {
    VendorRef: { value: String(inv.qbo_vendor_id) },
    DocNumber: String(inv.invoice_number).slice(0, 21), // QuickBooks limit
    TxnDate: inv.issue_date,
    CurrencyRef: { value: inv.currency },
    PrivateNote: `Invoice #${inv.id} from ${inv.file_name}, read by n8n. Approved by ${inv.decided_by || 'rule'}.`.slice(0, 4000),
    Line: lines,
  };
  if (inv.due_date) bill.DueDate = inv.due_date;

  return { json: { invoiceId: Number(inv.id), requestId: `invoice-${inv.id}`, bill }, pairedItem: { item: i } };
});
