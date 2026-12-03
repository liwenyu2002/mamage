export function isComposingKey(event) {
  const keyEvent = event.nativeEvent || event;
  return keyEvent.isComposing || keyEvent.keyCode === 229;
}
