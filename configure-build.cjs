// Restore the approved staging contact and the fixed QA client binding.
// These are public-facing identifiers. Never pass secrets as Docker build args.
const fs = require('node:fs')
const { PUBLIC_SUPPORT_EMAIL: email, APPROVED_QA_CLIENT: id } = process.env
if (!/^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+$/.test(email) || !/^[a-f0-9]{32}$/.test(id))
  throw Error('Missing or invalid staging build identifiers')
for (const file of ['agreement.js','admin.html','help-admin.html','server.js']) {
  const data = fs.readFileSync(file, 'utf8')
  const result = file === 'server.js' ? data.replaceAll('qa-client-placeholder', id) : data.replaceAll('support@example.test', email)
  if (data === result) throw Error('Missing placeholder in ' + file)
  fs.writeFileSync(file, result)
}
