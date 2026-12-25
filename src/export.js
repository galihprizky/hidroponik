function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date ? value.toISOString() : String(value);
  // Stop spreadsheet programs from evaluating device-supplied text as a formula.
  if (/^[=+\-@\t\r]/.test(text) && !Number.isFinite(Number(text))) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

// Sends a query result as a downloadable file.
export function sendDataset(res, filename, format, result) {
  res.attachment(`${filename}.${format}`);
  if (format === 'json') return res.json(result.rows);
  const columns = result.fields.map((field) => field.name);
  const lines = [columns, ...result.rows.map((row) => columns.map((column) => row[column]))]
    .map((cells) => cells.map(csvCell).join(','));
  res.send(`${lines.join('\r\n')}\r\n`);
}
