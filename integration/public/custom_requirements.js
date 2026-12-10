const rowHeaderRequest = /\brow\s+head(?:ers?|es)?\b|\brow\s+labels?\b/i;

export function includeCustomRequirements(requirements, customText) {
  const resolved = [...requirements];
  if (rowHeaderRequest.test(String(customText || ""))) {
    resolved.push("dom", "visuals", "rowHeaders");
  }
  return [...new Set(resolved)];
}
