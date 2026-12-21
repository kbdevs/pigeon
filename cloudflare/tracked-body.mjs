// Only the send path can assign trackingURL. Never accept markup from a draft.
export function trackedBody(draft) {
  const safe = draft.fields.body.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/\r\n?|\n/g, "<br>")
  return '<div style="white-space:pre-wrap">' + safe + '</div><img width="1" height="1" alt="" src="' + draft.trackingURL + '">'
}
