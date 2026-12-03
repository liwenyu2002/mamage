export function mergePage(previous, incoming = [], keyFor = item => String(item.id)) {
  const items = new Map(previous.map((item, index) => [keyFor(item, index), item]));
  incoming.forEach((item, index) => items.set(keyFor(item, previous.length + index), item));
  return [...items.values()];
}
