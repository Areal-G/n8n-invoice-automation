// n8n Code node "Normalize upload" (run once for all items).
// One endpoint, two shapes; every PDF becomes one item with its bytes as base64:
//   - multipart/form-data upload: every file field arrives as a binary property (curl -F file=@invoice.pdf)
//   - Postmark inbound email JSON: Attachments[] with base64 Content (other attachments, such as logos, are skipped)
// A file counts as a PDF by its first bytes ("%PDF-"), never by its name or declared content type.
// route = "valid"   -> stored once (SHA-256 of the bytes) and processed
// route = "invalid" -> 422 with the reasons; nothing is stored
const MAX_BYTES = Number($env.MAX_FILE_MB || 10) * 1024 * 1024;
const clean = (v, max = 300) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const isPdf = (buf) => buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-';

const request = $input.first();
const body = request.json.body || {};
const candidates = [];
let source = 'upload';
let sender = clean(body.from || body.sender, 254).toLowerCase() || null;
let subject = clean(body.subject) || null;

const binaryKeys = Object.keys(request.binary || {});
if (binaryKeys.length) {
  for (const key of binaryKeys) {
    const meta = request.binary[key];
    candidates.push({ name: clean(meta.fileName, 200) || `${key}.pdf`, bytes: await this.helpers.getBinaryDataBuffer(0, key) });
  }
} else if (Array.isArray(body.Attachments)) {
  source = 'email';
  sender = clean(body.FromFull?.Email || body.From, 254).toLowerCase() || null;
  subject = clean(body.Subject) || null;
  for (const a of body.Attachments) {
    candidates.push({ name: clean(a.Name, 200) || 'attachment', bytes: Buffer.from(String(a.Content || ''), 'base64') });
  }
}

const files = [];
const rejected = [];
for (const c of candidates) {
  if (!c.bytes.length) rejected.push({ file: c.name, reason: 'file is empty' });
  else if (c.bytes.length > MAX_BYTES) rejected.push({ file: c.name, reason: `file is larger than ${MAX_BYTES / 1024 / 1024} MB` });
  else if (!isPdf(c.bytes)) rejected.push({ file: c.name, reason: 'not a PDF' });
  else files.push(c);
}

if (!files.length) {
  const errors = candidates.length
    ? rejected.map((r) => `${r.file}: ${r.reason}`)
    : ['no file: send a PDF as a multipart field, or a Postmark inbound email with PDF attachments'];
  return [{ json: { route: 'invalid', errors, rejected } }];
}

return files.map((f) => ({
  json: {
    route: 'valid',
    file: { name: f.name, size: f.bytes.length, base64: f.bytes.toString('base64') },
    source,
    sender,
    subject,
    rejected,
  },
}));
