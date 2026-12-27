/** How `secret` could stand in a text; base64 without its padding, which other text may replace. */
const forms = (secret: Buffer): Record<string, string> => ({
  bytes: secret.toString('latin1'),
  hex: secret.toString('hex'),
  HEX: secret.toString('hex').toUpperCase(),
  base64: secret.toString('base64').replace(/=+$/, ''),
  base64url: secret.toString('base64url'),
});

/**
 * Where in `texts` one of `secrets` stands, and in which form: `<name of the text>: <form>`, each once.
 * Bytes are looked for as latin1, so give binary text in that form.
 */
export function findSecrets(secrets: Buffer[], texts: Record<string, string>): string[] {
  if (secrets.length === 0 || secrets.some((s) => s.length < 16 || s.every((b) => b === 0))) throw new Error('nothing to look for');
  const found = Object.entries(texts).flatMap(([name, text]) =>
    secrets.flatMap((secret) => Object.entries(forms(secret)).flatMap(([form, s]) => (text.includes(s) ? [`${name}: ${form}`] : []))),
  );
  return [...new Set(found)];
}
