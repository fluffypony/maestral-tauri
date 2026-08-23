export type IconName =
  | "activity"
  | "alert"
  | "arrow-down"
  | "arrow-up"
  | "check"
  | "chevron"
  | "external"
  | "file"
  | "folder"
  | "folders"
  | "logo"
  | "link"
  | "lock"
  | "pause"
  | "play"
  | "refresh"
  | "settings";

const paths: Record<IconName, string[]> = {
  activity: ["M4 12h3l2.2-5 4.2 10 2.4-5H20"],
  alert: ["M12 9v4", "M12 17h.01", "M10.3 3.6 2.2 18a2 2 0 0 0 1.75 3h16.1a2 2 0 0 0 1.75-3L13.7 3.6a2 2 0 0 0-3.4 0Z"],
  "arrow-down": ["M12 3v18", "m5 14 7 7 7-7"],
  "arrow-up": ["M12 21V3", "m19 10-7-7-7 7"],
  check: ["m5 12 4 4L19 6"],
  chevron: ["m9 18 6-6-6-6"],
  external: ["M14 4h6v6", "m20 4-9 9", "M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6"],
  file: ["M6 3h8l4 4v14H6Z", "M14 3v5h5"],
  folder: ["M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"],
  folders: ["M4 8a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z", "M7 6V5a2 2 0 0 1 2-2h4l2 2h3"],
  logo: ["m12 3-8 5.4 8 5.4 8-5.4L12 3Z", "M4 12v3.6L12 21v-3.8L4 12Z", "m20 12-8 5.2V21l8-5.4V12Z"],
  link: ["M10 13a5 5 0 0 0 7.1.1l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1", "M14 11a5 5 0 0 0-7.1-.1l-2 2A5 5 0 0 0 12 20l1.1-1.1"],
  lock: ["M6 10h12v10H6Z", "M8.5 10V7.5a3.5 3.5 0 0 1 7 0V10", "M12 14v2"],
  pause: ["M8 5v14", "M16 5v14"],
  play: ["m8 5 11 7-11 7Z"],
  refresh: ["M20 7v5h-5", "M4 17v-5h5", "M6.1 9A7 7 0 0 1 18 6l2 6", "M17.9 15A7 7 0 0 1 6 18l-2-6"],
  settings: ["M12 15.5A3.5 3.5 0 1 0 12 8a3.5 3.5 0 0 0 0 7.5Z", "M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.12 3.67-.08-.03a1.7 1.7 0 0 0-1.8.23l-.12.08a1.7 1.7 0 0 0-.76 1.34V22h-4.24v-.08a1.7 1.7 0 0 0-.76-1.34l-.12-.08a1.7 1.7 0 0 0-1.8-.23l-.08.03-2.12-3.67.06-.06A1.7 1.7 0 0 0 6.6 15v-.15a1.7 1.7 0 0 0-.98-1.54l-.08-.04V9.03l.08-.04a1.7 1.7 0 0 0 .98-1.54V7.3a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.12-3.67.08.03a1.7 1.7 0 0 0 1.8-.23l.12-.08A1.7 1.7 0 0 0 11.08.08V0h4.24v.08a1.7 1.7 0 0 0 .76 1.34l.12.08a1.7 1.7 0 0 0 1.8.23l.08-.03 2.12 3.67-.06.06a1.7 1.7 0 0 0-.34 1.88v.15a1.7 1.7 0 0 0 .98 1.54l.08.04v4.24l-.08.04a1.7 1.7 0 0 0-.98 1.54Z"],
};

export function icon(name: IconName, size = 20): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const data of paths[name]) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", data);
    svg.append(path);
  }
  return svg;
}
