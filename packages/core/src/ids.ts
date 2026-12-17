const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** Short random id with a type prefix, e.g. "d_k3x9q2m7a1". */
export function newId(prefix: "d" | "n" | "v"): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return `${prefix}_${out}`;
}
