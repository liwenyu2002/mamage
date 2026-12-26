import React from 'react';

// A prepared body may also supply the HTML for a later download or copy.
const cloneContent = content => content?.cloneNode?.(true);

// Each renderer must create fresh, purified nodes. Never reparse sanitized
// markup as HTML or replace a live editing surface on unrelated renders.
const PreviewBody = React.forwardRef(function PreviewBody({ value, render = cloneContent, ...props }, ref) {
  const host = React.useRef(null);
  React.useImperativeHandle(ref, () => host.current, []);
  React.useLayoutEffect(() => {
    const content = render(value);
    const target = host.current;
    if (content?.nodeType === 11) target.replaceChildren(content);
    else if (content?.localName === 'body') target.replaceChildren(...content.childNodes);
    else target.replaceChildren();
  }, [value, render]);
  return <div {...props} ref={host} />;
});

export default PreviewBody;
