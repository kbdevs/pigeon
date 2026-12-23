const SVG_NS = "http://www.w3.org/2000/svg"

export type IconName =
  | "settings"
  | "search"
  | "chevronLeft"
  | "chevronDown"
  | "chevronUp"
  | "chevronRight"
  | "arrowLeft"
  | "check"
  | "trash"
  | "star"
  | "starFilled"
  | "mailUnread"
  | "mailOpen"
  | "paperclip"
  | "download"
  | "image"
  | "shield"
  | "key"
  | "copy"
  | "inbox"
  | "personCircle"
  | "receipt"
  | "bell"
  | "send"
  | "file"
  | "archive"
  | "spam"
  | "folder"
  | "tag"
  | "plus"
  | "refresh"
  | "logOut"
  | "reply"
  | "forward"
  | "close"
  | "menu"
  | "compose"
  | "sparkles"
  | "replyAll"
  | "arrowUp"
  | "undo"
  | "eye"
  | "more"
  | "minus"
  | "expand"
  | "collapse"
  | "popOut"
  | "stop"
  | "alert"
  | "house"
  | "briefcase"
  | "cap"
  | "sliders"
  | "people"
  | "text"
  | "funnel"

const PATHS: Record<IconName, Array<[string, Record<string, string>]>> = {
  settings: [
    ["circle", { cx: "12", cy: "12", r: "3" }],
    [
      "path",
      {
        d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z",
      },
    ],
  ],
  search: [
    ["circle", { cx: "11", cy: "11", r: "7" }],
    ["path", { d: "m20 20-3.8-3.8" }],
  ],
  chevronLeft: [["path", { d: "m15 18-6-6 6-6" }]],
  chevronDown: [["path", { d: "m6 9 6 6 6-6" }]],
  chevronUp: [["path", { d: "m6 15 6-6 6 6" }]],
  chevronRight: [["path", { d: "m9 6 6 6-6 6" }]],
  arrowLeft: [["path", { d: "M20 12H5M11 6l-6 6 6 6" }]],
  check: [["path", { d: "m5 13 4 4L19 7" }]],
  trash: [
    ["path", { d: "M3 6h18" }],
    ["path", { d: "M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" }],
    ["path", { d: "M6 6l1 14a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-14" }],
    ["path", { d: "M10 11v6M14 11v6" }],
  ],
  star: [
    [
      "path",
      {
        d: "m12 3.2 2.7 5.47 6.04.88-4.37 4.26 1.03 6.01L12 16.98l-5.4 2.84 1.03-6.01-4.37-4.26 6.04-.88L12 3.2Z",
      },
    ],
  ],
  starFilled: [
    [
      "path",
      {
        d: "m12 3.2 2.7 5.47 6.04.88-4.37 4.26 1.03 6.01L12 16.98l-5.4 2.84 1.03-6.01-4.37-4.26 6.04-.88L12 3.2Z",
        fill: "currentColor",
      },
    ],
  ],
  mailUnread: [
    ["rect", { x: "3", y: "5", width: "18", height: "14", rx: "2" }],
    ["path", { d: "m3.5 6.5 8.5 6 8.5-6" }],
  ],
  mailOpen: [
    ["path", { d: "M3 10.2V18a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7.8a2 2 0 0 0-.9-1.66l-7-4.66a2 2 0 0 0-2.2 0l-7 4.66A2 2 0 0 0 3 10.2Z" }],
    ["path", { d: "m3.4 9.6 8.6 5.4 8.6-5.4" }],
  ],
  paperclip: [
    [
      "path",
      {
        d: "m21.44 11.05-9.19 9.19a5 5 0 0 1-7.07-7.07l9.2-9.19a3.5 3.5 0 0 1 4.95 4.95l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48",
      },
    ],
  ],
  download: [
    ["path", { d: "M12 4v11m0 0-4-4m4 4 4-4" }],
    ["path", { d: "M4 19h16" }],
  ],
  image: [
    ["rect", { x: "3", y: "4", width: "18", height: "16", rx: "2" }],
    ["circle", { cx: "8.5", cy: "9.5", r: "1.5" }],
    ["path", { d: "m21 16-5-5-6 6-2.5-2.5L3 19" }],
  ],
  key: [
    ["circle", { cx: "8", cy: "16", r: "4" }],
    ["path", { d: "m10.8 13.2 8.7-8.7M15 9l3 3M18 6l2 2" }],
  ],
  shield: [
    ["path", { d: "M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z" }],
  ],
  copy: [
    ["rect", { x: "9", y: "9", width: "11", height: "11", rx: "2" }],
    ["path", { d: "M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" }],
  ],
  personCircle: [
    ["circle", { cx: "12", cy: "12", r: "10" }],
    ["circle", { cx: "12", cy: "9", r: "3" }],
    ["path", { d: "M5 19a8 8 0 0 1 14 0" }],
  ],
  receipt: [
    ["path", { d: "M5 22V2l3.5 2L12 2l3.5 2L19 2v20l-3.5-2-3.5 2-3.5-2L5 22ZM9 9h6m-6 4h6" }],
  ],
  bell: [
    ["path", { d: "M6 9a6 6 0 0 1 12 0c0 6 3 6 3 8H3c0-2 3-2 3-8ZM10 20a2.5 2.5 0 0 0 4 0" }],
  ],
  inbox: [
    ["path", { d: "M4 13V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7" }],
    ["path", { d: "M4 13h4.5l1.5 2.5h4L15.5 13H20v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-5Z" }],
  ],
  send: [
    ["path", { d: "m21 3-9.5 9.5" }],
    ["path", { d: "m21 3-6.5 18-3-8.5L3 9.5 21 3Z" }],
  ],
  file: [
    ["path", { d: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" }],
    ["path", { d: "M14 3v5h5" }],
  ],
  archive: [
    ["rect", { x: "3", y: "4", width: "18", height: "4", rx: "1" }],
    ["path", { d: "M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8" }],
    ["path", { d: "M10 12h4" }],
  ],
  spam: [
    ["path", { d: "M7.86 3h8.28L21 7.86v8.28L16.14 21H7.86L3 16.14V7.86L7.86 3Z" }],
    ["path", { d: "M12 8v4M12 16h.01" }],
  ],
  folder: [
    ["path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" }],
  ],
  tag: [
    ["path", { d: "M20 12.6 12.6 20a2 2 0 0 1-2.8 0L4 14.2V4h10.2l5.8 5.8a2 2 0 0 1 0 2.8Z" }],
    ["circle", { cx: "8.5", cy: "8.5", r: "1.2", fill: "currentColor" }],
  ],
  plus: [["path", { d: "M12 5v14M5 12h14" }]],
  refresh: [
    ["path", { d: "M20 11a8 8 0 0 0-14.5-4.5L3 9" }],
    ["path", { d: "M3 4v5h5" }],
    ["path", { d: "M4 13a8 8 0 0 0 14.5 4.5L21 15" }],
    ["path", { d: "M21 20v-5h-5" }],
  ],
  logOut: [
    ["path", { d: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" }],
    ["path", { d: "m16 17 5-5-5-5M21 12H9" }],
  ],
  reply: [
    ["path", { d: "m9 14-5-5 5-5" }],
    ["path", { d: "M20 20v-7a4 4 0 0 0-4-4H4" }],
  ],
  forward: [
    ["path", { d: "m15 14 5-5-5-5" }],
    ["path", { d: "M4 20v-7a4 4 0 0 1 4-4h12" }],
  ],
  close: [["path", { d: "M18 6 6 18M6 6l12 12" }]],
  sparkles: [
    ["path", { d: "M10.2 5.2c.7 4 2.3 5.6 6.3 6.3-4 .7-5.6 2.3-6.3 6.3-.7-4-2.3-5.6-6.3-6.3 4-.7 5.6-2.3 6.3-6.3Z", fill: "currentColor" }],
    ["path", { d: "M18 2.8c.3 1.8 1 2.5 2.8 2.8-1.8.3-2.5 1-2.8 2.8-.3-1.8-1-2.5-2.8-2.8 1.8-.3 2.5-1 2.8-2.8Z", fill: "currentColor", "stroke-width": "0.8" }],
    ["path", { d: "M18.5 16.3c.25 1.5.85 2.1 2.3 2.3-1.45.25-2.05.85-2.3 2.3-.25-1.45-.85-2.05-2.3-2.3 1.45-.2 2.05-.8 2.3-2.3Z", fill: "currentColor", "stroke-width": "0.8" }],
  ],
  replyAll: [
    ["path", { d: "m7.5 14-5-5 5-5" }],
    ["path", { d: "m12.5 14-5-5 5-5" }],
    ["path", { d: "M21.5 20v-7a4 4 0 0 0-4-4h-10" }],
  ],
  arrowUp: [["path", { d: "M12 19V5M6 11l6-6 6 6" }]],
  undo: [
    ["path", { d: "M8.5 14 4 9.5 8.5 5" }],
    ["path", { d: "M4 9.5h10a5.5 5.5 0 0 1 0 11h-4" }],
  ],
  eye: [
    ["path", { d: "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" }],
    ["circle", { cx: "12", cy: "12", r: "2.8" }],
  ],
  more: [
    ["circle", { cx: "5.5", cy: "12", r: "1.3", fill: "currentColor", stroke: "none" }],
    ["circle", { cx: "12", cy: "12", r: "1.3", fill: "currentColor", stroke: "none" }],
    ["circle", { cx: "18.5", cy: "12", r: "1.3", fill: "currentColor", stroke: "none" }],
  ],
  minus: [["path", { d: "M6 12h12" }]],
  expand: [["path", { d: "M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7" }]],
  collapse: [["path", { d: "M20 10h-6V4M14 10l6.5-6.5M4 14h6v6M10 14l-6.5 6.5" }]],
  popOut: [
    ["path", { d: "M14 4h6v6M20 4l-8.5 8.5" }],
    ["path", { d: "M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" }],
  ],
  stop: [["rect", { x: "7", y: "7", width: "10", height: "10", rx: "2", fill: "currentColor" }]],
  alert: [
    ["circle", { cx: "12", cy: "12", r: "9" }],
    ["path", { d: "M12 7.5v5M12 16h.01" }],
  ],
  house: [["path", { d: "M4 10.5 12 4l8 6.5V19a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 19v-8.5ZM9.5 20.5v-6h5v6" }]],
  briefcase: [
    ["rect", { x: "3", y: "7.5", width: "18", height: "12", rx: "2" }],
    ["path", { d: "M8.5 7.5V6a1.5 1.5 0 0 1 1.5-1.5h4A1.5 1.5 0 0 1 15.5 6v1.5M3 12.5h18" }],
  ],
  cap: [
    ["path", { d: "M12 5 2 9.5 12 14l10-4.5L12 5Z" }],
    ["path", { d: "M6 11.5V16c0 1.3 2.700 2.8 6 2.8s6-1.5 6-2.8v-4.5" }],
  ],
  sliders: [
    ["path", { d: "M4 7h9M19 7h1M4 17h1M11 17h9" }],
    ["circle", { cx: "16", cy: "7", r: "2.5" }],
    ["circle", { cx: "8", cy: "17", r: "2.5" }],
  ],
  people: [
    ["circle", { cx: "9", cy: "8.5", r: "3.5" }],
    ["path", { d: "M2.5 19.5a6.5 6.5 0 0 1 13 0M16 5.3a3.5 3.5 0 0 1 0 6.400M18 14.3a6.5 6.5 0 0 1 3.5 5.200" }],
  ],
  funnel: [["path", { d: "M5 7h14M8 12h8M10.5 17h3" }]],
  text: [["path", { d: "M4 6h16M4 12h16M4 18h10" }]],
  menu: [["path", { d: "M4 7h16M4 12h16M4 17h16" }]],
  compose: [
    ["path", { d: "M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6" }],
    ["path", { d: "M18.375 3.625a2.121 2.121 0 1 1 3 3L12 16l-4 1 1-4 9.375-9.375Z" }],
  ],
}

export function icon(name: IconName, size = 16, className = ""): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("width", String(size))
  svg.setAttribute("height", String(size))
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "1.6")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  svg.setAttribute("aria-hidden", "true")
  if (className) svg.setAttribute("class", className)
  for (const [tag, attrs] of PATHS[name]) {
    const child = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) child.setAttribute(k, v)
    svg.appendChild(child)
  }
  return svg
}
