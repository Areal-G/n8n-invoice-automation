// n8n Code node "Summarize intake" (run once for all items).
// One answer for the whole request: an email can carry several PDFs, some new, some already seen.
//   202 when at least one invoice was accepted (processing continues after the answer)
//   200 with duplicate: true when every PDF was already stored (the sender retried; nothing to do)
const files = $('Normalize upload').all().map((i) => i.json);
const accepted = [];
const duplicates = [];
$input.all().forEach((item, i) => {
  const file = files[i]?.file?.name ?? null;
  if (item.json.id) accepted.push({ id: Number(item.json.id), file });
  else duplicates.push({ file, existingId: item.json.existing_id ? Number(item.json.existing_id) : null });
});

return [{
  json: {
    statusCode: accepted.length ? 202 : 200,
    response: {
      ok: true,
      duplicate: accepted.length === 0,
      accepted,
      duplicates,
      skipped: files[0]?.rejected ?? [],
    },
    startIds: accepted.map((a) => a.id),
  },
}];
