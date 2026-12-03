export function isComposingKey(event) {
  const keyEvent = event.nativeEvent || event;
  return keyEvent.isComposing || keyEvent.keyCode === 229;
}

export function hasOpenModal() {
  return Boolean(document.querySelector('dialog:modal, .mamage-modal-mask'));
}
