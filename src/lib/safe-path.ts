// Only a path on this site, so a crafted link cannot send someone elsewhere
// after they sign in. Browsers drop tabs and newlines from an address and read
// "\" as "/", so either could hide the "//" of another host.
export function safeNextPath(next: string | undefined | null, fallback = "/"): string {
  if (!next || !/^\/(?!\/)[^\\\u0000-\u001f\u007f]*$/.test(next)) return fallback;
  return next;
}
