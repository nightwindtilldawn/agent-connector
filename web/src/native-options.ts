/** Reading an enabled provider's model list can start its native client. A recovery preview only lists
 * options until the owner picks a provider. Keep explaining an unavailable choice while it remains so.
 * An ordinary first preview keeps its existing default. */
export function providerSelection(options: readonly { id: string; disabled?: string }[], recovering?: string): string {
  const previous = options.find((option) => option.id === recovering && option.disabled);
  if (previous) return previous.id;
  const usable = options.find((option) => !option.disabled);
  if (!usable) return options[0]?.id ?? "";
  return recovering === undefined ? usable.id : "";
}
