// Only the send path can assign trackingURL. Never accept markup from a draft.
export function trackedBody(draft) {
  const disclosure = "This message uses an image to report the first load to the sender."
  const text = draft.fields.body
  const safe = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/\r\n?|\n/g, "<br>")
  return {
    plain: text + "\n\n" + disclosure,
    html: '<div style="white-space:pre-wrap">' + safe + '</div><p><small>' + disclosure +
      '</small></p><img width="1" height="1" alt="" src="' + draft.trackingURL + '">',
  }
}
